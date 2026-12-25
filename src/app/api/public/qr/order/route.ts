import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { getCurrentSession } from '@/lib/auth/session';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { initializePaymentWithProvider } from '@/lib/payments/providers';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import { generateRef, handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    if (!(await checkRequestRateLimit(req, 'qrorder', 60, 60_000)).allowed) {
      return NextResponse.json({ error: 'Too many order attempts. Please wait a moment.' }, { status: 429 });
    }
    const body = await req.json();
    const qrToken = String(body.qrToken || '').trim();
    if (!qrToken) {
      return NextResponse.json({ error: 'QR token is required' }, { status: 400 });
    }

    const db = await getDb();
    let targetType: 'table' | 'room' | null = null;
    let targetRow: { id: string; business_id: string; branch_id: string; label: string } | undefined;

    const tbl = (await db
      .prepare(
        `SELECT t.id, t.business_id, t.branch_id, t.table_number AS label
         FROM tables t
         JOIN businesses b ON b.id = t.business_id
         WHERE t.qr_token = ? AND b.status = 'active'`
      )
      .get(qrToken)) as { id: string; business_id: string; branch_id: string; label: string } | undefined;

    if (tbl) {
      targetType = 'table';
      targetRow = tbl;
    } else {
      const rm = (await db
        .prepare(
          `SELECT r.id, r.business_id, r.branch_id, r.room_number AS label
           FROM rooms r
           JOIN businesses b ON b.id = r.business_id
           WHERE r.qr_token = ? AND r.is_active = 1 AND b.status = 'active'`
        )
        .get(qrToken)) as { id: string; business_id: string; branch_id: string; label: string } | undefined;
      if (rm) {
        targetType = 'room';
        targetRow = rm;
      }
    }

    if (!targetRow || !targetType) {
      return NextResponse.json({ error: 'Invalid or expired QR code' }, { status: 404 });
    }

    await assertSubscriptionAccess(db, targetRow.business_id);

    const session = await getCurrentSession(req);
    const guestName = String(body.guestName || session?.fullName || `${targetType === 'table' ? 'Table' : 'Room'} ${targetRow.label} Guest`).trim();
    const rawPaymentMethod = String(body.paymentMethod || 'cash');
    if (rawPaymentMethod === 'flutterwave') {
      return NextResponse.json(
        { error: 'Flutterwave is no longer supported. Please select Paystack or pay at the business.' },
        { status: 400 }
      );
    }
    const paymentMethod = rawPaymentMethod as
      | 'cash'
      | 'pos_card'
      | 'bank_transfer'
      | 'paystack'
      | 'online';
    const isOnlineGateway = paymentMethod === 'paystack' || paymentMethod === 'online';
    const gatewayProvider = 'paystack';
    const gatewayRef = isOnlineGateway ? generateRef('GW') : '';

    const biz = (await db.prepare(`SELECT currency FROM businesses WHERE id = ?`).get(targetRow.business_id)) as {
      currency: string;
    };

    // Public QR orders ALWAYS begin unpaid/pending; settlement requires verified Paystack payment or authorized staff confirmation.
    const result = await withTenantTransaction(targetRow.business_id, async (tx) => {
      return createAndRouteOrder(tx, {
        businessId: targetRow!.business_id,
        branchId: targetRow!.branch_id,
        customerId: session?.customerId ?? null,
        customerUserId: session?.userId ?? null,
        customerName: guestName,
        orderType: targetType === 'room' ? 'room_service' : 'dine_in',
        tableId: targetType === 'table' ? targetRow!.id : null,
        roomId: targetType === 'room' ? targetRow!.id : null,
        tableOrRoomLabel:
          targetType === 'table' ? `Table ${targetRow!.label} (QR)` : `Room ${targetRow!.label} (QR)`,
        specialInstructions: String(body.specialInstructions || ''),
        paymentChoice: isOnlineGateway ? `online_${gatewayProvider}` : 'pay_at_business',
        gatewayRef,
        gatewayProvider: isOnlineGateway ? gatewayProvider : '',
        items: body.items || [],
        createdByUserId: session?.userId ?? null,
        createdByName: guestName,
        isCustomerSelfOrder: true,
        clientTxId: body.clientTxId || null,
      });
    });

    const appBase = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '') || req.nextUrl.origin;
    const effectiveRef = gatewayRef || generateRef('GW');
    const paymentGateway = await initializePaymentWithProvider(db, {
      businessId: targetRow.business_id,
      provider: isOnlineGateway ? gatewayProvider : (paymentMethod as 'cash' | 'pos_card' | 'bank_transfer'),
      amount: result.totalAmount,
      currency: biz?.currency || 'NGN',
      customerEmail: session?.email || 'qr-guest@hospitality.local',
      reference: effectiveRef,
      scope: 'business_customer',
      metadata: {
        scope: 'business_customer',
        businessId: targetRow.business_id,
        orderId: result.orderId,
        folioId: result.folioId,
      },
      callbackUrl: `${appBase}/q/${encodeURIComponent(qrToken)}?gatewayRef=${encodeURIComponent(effectiveRef)}`,
      requestedMode: body.requestedMode === 'live' ? 'live' : undefined,
    });

    if (
      isOnlineGateway &&
      !('deduplicated' in result && result.deduplicated) &&
      paymentGateway.reference &&
      paymentGateway.reference !== gatewayRef
    ) {
      await withTenantTransaction(targetRow.business_id, (tx) =>
        tx
          .prepare(`UPDATE orders SET gateway_ref = ? WHERE id = ? AND business_id = ? AND payment_status != 'paid'`)
          .run(paymentGateway.reference, result.orderId, targetRow.business_id)
      );
    }

    return NextResponse.json(
      {
        ...result,
        requiresPaymentVerification: isOnlineGateway && result.totalAmount > 0,
        paymentGateway,
      },
      { status: 201 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
