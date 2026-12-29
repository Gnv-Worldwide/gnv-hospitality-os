import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { getCurrentSession } from '@/lib/auth/session';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { isBusinessPaymentMethodEnabled } from '@/lib/payments/business-config';
import { assertGatewayActiveOrThrow } from '@/lib/payments/gateway-control';
import { initializePaymentWithProvider } from '@/lib/payments/providers';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import { generateRef, handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    if (!(await checkRequestRateLimit(req, 'qrorder', 60, 60_000)).allowed) {
      return NextResponse.json({ error: 'Too many order attempts. Please wait a moment.' }, { status: 429 });
    }
    const body = await parseBoundedJson<Record<string, any>>(req, 64 * 1024);
    const qrToken = String(body.qrToken || '').trim();
    if (!qrToken) {
      return NextResponse.json({ error: 'QR token is required' }, { status: 400 });
    }

    const db = await getDb();
    let targetType: 'table' | 'room' | null = null;
    let targetRow: { id: string; business_id: string; branch_id: string; label: string } | undefined;

    if (db.dialect === 'postgres') {
      const qrTarget = (await db
        .prepare(`SELECT * FROM public.public_resolve_qr_target(?)`)
        .get(qrToken)) as
        | { kind: 'table' | 'room'; target_id: string; business_id: string; branch_id: string; label: string }
        | undefined;
      if (qrTarget) {
        targetType = qrTarget.kind;
        targetRow = {
          id: qrTarget.target_id,
          business_id: qrTarget.business_id,
          branch_id: qrTarget.branch_id,
          label: qrTarget.label,
        };
      }
    } else {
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
    }

    if (!targetRow || !targetType) {
      return NextResponse.json({ error: 'Invalid or expired QR code' }, { status: 404 });
    }

    const rawPaymentMethod = String(body.paymentMethod || 'cash');
    if (rawPaymentMethod === 'flutterwave') {
      await assertGatewayActiveOrThrow(db, 'flutterwave', {
        channel: 'public_qr_order',
        businessId: targetRow.business_id,
      });
    }
    const paymentMethod = rawPaymentMethod as
      | 'cash'
      | 'pos_card'
      | 'bank_transfer'
      | 'paystack'
      | 'flutterwave'
      | 'online';
    const isOnlineGateway =
      paymentMethod === 'paystack' || paymentMethod === 'flutterwave' || paymentMethod === 'online';
    const gatewayProvider = paymentMethod === 'flutterwave' ? 'flutterwave' : 'paystack';

    const bizCheck = await withTenantTransaction(targetRow.business_id, async (tx) => {
      await assertSubscriptionAccess(tx, targetRow!.business_id);
      const methodKey = isOnlineGateway
        ? gatewayProvider
        : paymentMethod === 'bank_transfer'
          ? 'bank_transfer'
          : paymentMethod === 'pos_card'
            ? 'pos_card'
            : 'cash';
      if (!(await isBusinessPaymentMethodEnabled(tx, targetRow!.business_id, methodKey))) {
        return { error: `Selected payment method (${methodKey}) is currently disabled by this business.`, status: 400 as const };
      }
      const row = (await tx.prepare(`SELECT currency FROM businesses WHERE id = ?`).get(targetRow!.business_id)) as {
        currency: string;
      };
      return { currency: row?.currency || 'NGN' };
    });
    if ('error' in bizCheck && bizCheck.error) {
      return NextResponse.json({ error: bizCheck.error }, { status: bizCheck.status });
    }
    const biz = { currency: bizCheck.currency };

    const session = await getCurrentSession(req);
    const guestName = String(body.guestName || session?.fullName || `${targetType === 'table' ? 'Table' : 'Room'} ${targetRow.label} Guest`).trim();
    const gatewayRef = isOnlineGateway ? generateRef('GW') : '';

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
