import { NextRequest, NextResponse } from 'next/server';
import { getDb, withCustomerTransaction, withTenantTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { isBusinessPaymentMethodEnabled } from '@/lib/payments/business-config';
import { assertGatewayActiveOrThrow, type GatewayProviderId } from '@/lib/payments/gateway-control';
import { initializePaymentWithProvider } from '@/lib/payments/providers';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { generateRef, handleApiError, parseBoundedJson } from '@/lib/utils/format';

/**
 * Initiates (or re-initiates) a real business-owned Paystack checkout session for an
 * existing unpaid customer booking or order so "Pay Balance Now" / "Pay Online Now"
 * always routes through Paystack and persists a real server-issued gatewayRef.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    if (!session.customerId) {
      return NextResponse.json({ error: 'Customer session required' }, { status: 403 });
    }

    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);
    const orderId = body.orderId ? String(body.orderId).trim() : null;
    const reservationId = body.reservationId ? String(body.reservationId).trim() : null;
    if (!orderId && !reservationId) {
      return NextResponse.json({ error: 'orderId or reservationId required' }, { status: 400 });
    }

    const rawProvider = String(body.provider || 'paystack');
    if (rawProvider !== 'paystack' && rawProvider !== 'flutterwave') {
      return NextResponse.json({ error: 'Unsupported payment provider.' }, { status: 400 });
    }
    const provider = rawProvider as GatewayProviderId;
    const db = await getDb();
    await assertGatewayActiveOrThrow(db, provider, {
      channel: 'customer_payment_initiate',
      actorUserId: session.userId,
      actorName: session.fullName,
    });

    const targetRow = await withCustomerTransaction(session.userId, session.customerId, async (tx) => {
      if (orderId) {
        const ord = (await tx
          .prepare(
            `SELECT id, order_ref, business_id, folio_id, total_amount, amount_paid, payment_status
             FROM orders WHERE id = ? AND customer_id = ? LIMIT 1`
          )
          .get(orderId, session.customerId)) as
          | {
              id: string;
              order_ref: string;
              business_id: string;
              folio_id: string | null;
              total_amount: number;
              amount_paid: number;
              payment_status: string;
            }
          | undefined;
        if (!ord) return null;
        return {
          kind: 'order' as const,
          entityId: ord.id,
          entityRef: ord.order_ref,
          businessId: String(ord.business_id),
          folioId: String(ord.folio_id || ''),
          remainingAmount: Math.max(0, Number(ord.total_amount || 0) - Number(ord.amount_paid || 0)),
          alreadyPaid: String(ord.payment_status) === 'paid',
        };
      }

      const resv = (await tx
        .prepare(
          `SELECT id, booking_ref, business_id, folio_id, balance_due, guest_email, status
           FROM reservations WHERE id = ? AND customer_id = ? LIMIT 1`
        )
        .get(reservationId, session.customerId)) as
        | {
            id: string;
            booking_ref: string;
            business_id: string;
            folio_id: string | null;
            balance_due: number;
            guest_email?: string | null;
            status: string;
          }
        | undefined;
      if (!resv) return null;
      return {
        kind: 'reservation' as const,
        entityId: resv.id,
        entityRef: resv.booking_ref,
        businessId: String(resv.business_id),
        folioId: String(resv.folio_id || ''),
        remainingAmount: Math.max(0, Number(resv.balance_due || 0)),
        alreadyPaid: Number(resv.balance_due || 0) <= 0.01,
        guestEmail: resv.guest_email ? String(resv.guest_email) : null,
        reservationStatus: String(resv.status),
      };
    });

    if (!targetRow) {
      return NextResponse.json({ error: orderId ? 'Order not found' : 'Booking not found' }, { status: 404 });
    }
    if (targetRow.alreadyPaid || targetRow.remainingAmount <= 0.01) {
      return NextResponse.json({ error: 'This balance is already settled.' }, { status: 400 });
    }
    if (targetRow.kind === 'reservation' && ['cancelled', 'no_show'].includes(targetRow.reservationStatus)) {
      return NextResponse.json({ error: 'Cancelled reservations cannot accept online payments.' }, { status: 400 });
    }

    const bizCheck = await withTenantTransaction(targetRow.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, targetRow.businessId);
      if (!(await isBusinessPaymentMethodEnabled(tx, targetRow.businessId, 'paystack'))) {
        return { error: 'Paystack online payments are not enabled for this business.', status: 400 as const };
      }
      const biz = (await tx
        .prepare(`SELECT name, currency, status FROM businesses WHERE id = ? LIMIT 1`)
        .get(targetRow.businessId)) as { name: string; currency: string; status: string } | undefined;
      if (!biz || biz.status !== 'active') {
        return { error: 'Business is not currently accepting online payments.', status: 400 as const };
      }
      return { biz };
    });

    if ('error' in bizCheck && bizCheck.error) {
      return NextResponse.json({ error: bizCheck.error }, { status: bizCheck.status });
    }

    const gatewayRef = generateRef('GW');
    const appBase = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '') || req.nextUrl.origin;
    const callbackUrl =
      targetRow.kind === 'order'
        ? `${appBase}/customer?tab=orders&gatewayRef=${encodeURIComponent(gatewayRef)}&orderId=${encodeURIComponent(targetRow.entityId)}`
        : `${appBase}/customer?tab=bookings&gatewayRef=${encodeURIComponent(gatewayRef)}&reservationId=${encodeURIComponent(targetRow.entityId)}`;

    const paymentGateway = await initializePaymentWithProvider(db, {
      businessId: targetRow.businessId,
      provider,
      amount: targetRow.remainingAmount,
      currency: bizCheck.biz!.currency || 'NGN',
      customerEmail: (targetRow.kind === 'reservation' ? targetRow.guestEmail : null) || session.email,
      reference: gatewayRef,
      scope: 'business_customer',
      metadata: {
        scope: 'business_customer',
        businessId: targetRow.businessId,
        orderId: targetRow.kind === 'order' ? targetRow.entityId : undefined,
        reservationId: targetRow.kind === 'reservation' ? targetRow.entityId : undefined,
        folioId: targetRow.folioId || undefined,
      },
      callbackUrl,
      requestedMode: body.requestedMode === 'live' ? 'live' : undefined,
    });

    const effectiveRef = paymentGateway.reference || gatewayRef;
    await withTenantTransaction(targetRow.businessId, async (tx) => {
      if (targetRow.kind === 'order') {
        await tx
          .prepare(
            `UPDATE orders
             SET gateway_ref = ?, gateway_provider = ?, updated_at = datetime('now')
             WHERE id = ? AND business_id = ? AND payment_status != 'paid'`
          )
          .run(effectiveRef, provider, targetRow.entityId, targetRow.businessId);
      } else {
        await tx
          .prepare(
            `UPDATE reservations
             SET gateway_ref = ?, updated_at = datetime('now')
             WHERE id = ? AND business_id = ? AND balance_due > 0.01`
          )
          .run(effectiveRef, targetRow.entityId, targetRow.businessId);
      }
    });

    return NextResponse.json({
      gatewaySession: {
        orderId: targetRow.kind === 'order' ? targetRow.entityId : undefined,
        reservationId: targetRow.kind === 'reservation' ? targetRow.entityId : undefined,
        entityRef: targetRow.entityRef,
        businessName: bizCheck.biz!.name,
        amount: targetRow.remainingAmount,
        currency: bizCheck.biz!.currency || 'NGN',
        provider: 'paystack' as const,
        gatewayRef: effectiveRef,
        mode: paymentGateway.mode,
        authorizationUrl: paymentGateway.authorizationUrl,
        requiresExternalRedirect: paymentGateway.requiresExternalRedirect,
        instructions: paymentGateway.instructions,
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
