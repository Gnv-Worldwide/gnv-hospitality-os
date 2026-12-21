import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { verifyPaymentWithProvider } from '@/lib/payments/providers';
import { applyPaymentToFolio } from '@/lib/domain/folios';
import { createNotification, recordAuditLog } from '@/lib/domain/audit';
import { sendPaymentConfirmationEmail } from '@/lib/email/transactional-notices';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    if (!session.customerId) {
      return NextResponse.json({ error: 'Customer profile required' }, { status: 403 });
    }

    const body = await req.json();
    const orderId = body.orderId ? String(body.orderId) : null;
    const reservationId = body.reservationId ? String(body.reservationId) : null;
    const rawProvider = String(body.provider || 'paystack');
    if (rawProvider === 'flutterwave') {
      return NextResponse.json(
        { error: 'Flutterwave has been removed. Only Paystack verification is supported.' },
        { status: 400 }
      );
    }
    const provider = rawProvider as 'paystack' | 'online';
    const gatewayRef = String(body.gatewayRef || '').trim();
    const confirmSandbox = Boolean(body.confirmSandbox);

    if ((!orderId && !reservationId) || !gatewayRef) {
      return NextResponse.json({ error: 'orderId or reservationId and gatewayRef are required' }, { status: 400 });
    }

    const db = await getDb();
    let businessId = '';
    let folioId = '';
    let expectedAmount = 0;
    let entityRef = '';
    let folioChargeId: string | null = null;

    if (orderId) {
      const ord = (await db
        .prepare(`SELECT * FROM orders WHERE id = ? AND customer_id = ?`)
        .get(orderId, session.customerId)) as Record<string, unknown> | undefined;
      if (!ord) {
        return NextResponse.json({ error: 'Order not found' }, { status: 404 });
      }
      if (ord.payment_status === 'paid') {
        return NextResponse.json({
          ok: true,
          verified: true,
          status: 'successful',
          alreadyPaid: true,
          orderRef: ord.order_ref,
          amountPaid: ord.amount_paid,
        });
      }
      businessId = String(ord.business_id);
      folioId = String(ord.folio_id || '');
      expectedAmount = Math.max(0, Number(ord.total_amount) - Number(ord.amount_paid || 0));
      entityRef = String(ord.order_ref);
    } else if (reservationId) {
      const resv = (await db
        .prepare(`SELECT * FROM reservations WHERE id = ? AND customer_id = ?`)
        .get(reservationId, session.customerId)) as Record<string, unknown> | undefined;
      if (!resv) {
        return NextResponse.json({ error: 'Reservation not found' }, { status: 404 });
      }
      if (Number(resv.balance_due) <= 0.01) {
        return NextResponse.json({
          ok: true,
          verified: true,
          status: 'successful',
          alreadyPaid: true,
          bookingRef: resv.booking_ref,
          amountPaid: resv.amount_paid,
        });
      }
      businessId = String(resv.business_id);
      folioId = String(resv.folio_id || '');
      expectedAmount = Number(resv.balance_due);
      entityRef = String(resv.booking_ref);
      const resCharge = (await db
        .prepare(`SELECT id FROM folio_charges WHERE folio_id = ? AND source_type = 'reservation' AND source_id = ? LIMIT 1`)
        .get(folioId, reservationId)) as { id: string } | undefined;
      folioChargeId = resCharge?.id || null;
    }

    const biz = (await db
      .prepare(
        `SELECT b.name, b.currency, bp.email AS business_email
         FROM businesses b
         LEFT JOIN business_profiles bp ON bp.business_id = b.id
         WHERE b.id = ?`
      )
      .get(businessId)) as { name?: string; currency?: string; business_email?: string } | undefined;

    const verification = await verifyPaymentWithProvider(db, {
      businessId,
      provider,
      reference: gatewayRef,
      expectedAmount,
      expectedCurrency: biz?.currency || 'NGN',
      confirmSandbox,
      simulatedSuccess: body.simulatedSuccess,
      requestedMode: body.requestedMode === 'live' ? 'live' : undefined,
    });

    if (!verification.verified) {
      await withTenantTransaction(businessId, (tx) =>
        recordAuditLog(tx, {
          businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: `payment_verification_${verification.status}`,
          entityType: orderId ? 'order' : 'reservation',
          entityId: orderId || reservationId || gatewayRef,
          newValue: {
            provider,
            gatewayRef,
            status: verification.status,
            message: verification.message,
          },
        })
      );
      return NextResponse.json(
        {
          error: verification.message,
          verified: false,
          status: verification.status,
          providerRef: verification.providerRef,
        },
        { status: 402 }
      );
    }

    const paymentMethod = 'paystack';

    const settled = await withTenantTransaction(businessId, async (tx) => {
      let targetChargeId = folioChargeId;
      if (!targetChargeId && orderId) {
        const ordCharge = (await tx
          .prepare(`SELECT id, payment_status FROM folio_charges WHERE folio_id = ? AND source_type = 'order' AND source_id = ? LIMIT 1`)
          .get(folioId, orderId)) as { id: string; payment_status: string } | undefined;
        const ordCharges = (await tx
          .prepare(`SELECT id FROM folio_charges WHERE folio_id = ? AND source_type = 'order' AND source_id = ?`)
          .all(folioId, orderId)) as Array<{ id: string }>;
        if (ordCharges.length === 1 && ordCharge) {
          targetChargeId = ordCharge.id;
        }
      }

      const applied = await applyPaymentToFolio(tx, {
        businessId,
        folioId,
        folioChargeId: targetChargeId,
        payments: [{ method: paymentMethod, amount: expectedAmount, providerRef: verification.providerRef }],
        actorUserId: session.userId,
        actorName: session.fullName,
        notes: `Verified online payment (${verification.providerRef}) for ${entityRef}`,
        clientTxId: `verify-${verification.providerRef}`,
      });

      if (orderId) {
        await tx
          .prepare(`UPDATE orders SET gateway_ref = ?, gateway_provider = ?, updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(verification.providerRef, paymentMethod, orderId, businessId);
      }
      if (reservationId) {
        await tx
          .prepare(`UPDATE reservations SET gateway_ref = ?, updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(verification.providerRef, reservationId, businessId);
      }

      await createNotification(tx, {
        businessId,
        recipientUserId: session.userId,
        recipientRole: 'customer',
        category: 'payment_confirmed',
        title: `Payment Confirmed: ${entityRef}`,
        message: `Verified ${paymentMethod.toUpperCase()} payment of ${expectedAmount} (Receipt ${applied.receiptNumber}).`,
        linkUrl: orderId ? '/customer?tab=orders' : '/customer?tab=bookings',
      });

      return applied;
    });

    await sendPaymentConfirmationEmail({
      to: session.email,
      customerName: session.fullName,
      businessName: biz?.name || 'HOSPITALITY OS Partner',
      businessEmail: biz?.business_email || undefined,
      entityRef,
      receiptNumber: settled.receiptNumber,
      amountPaid: expectedAmount,
      currency: biz?.currency || 'NGN',
      paymentMethod,
    });

    return NextResponse.json({
      verified: true,
      transactionStatus: verification.status,
      mode: verification.mode,
      providerRef: verification.providerRef,
      receiptNumber: settled.receiptNumber,
      balanceDue: settled.balanceDue,
      status: settled.status,
      entityRef,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
