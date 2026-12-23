import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { verifyPaymentWithProvider } from '@/lib/payments/providers';
import { applyPaymentToFolio } from '@/lib/domain/folios';
import { createNotification, recordAuditLog } from '@/lib/domain/audit';
import { sendPaymentConfirmationEmail } from '@/lib/email/transactional-notices';
import { handleApiError, safeJsonParse } from '@/lib/utils/format';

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
    const provider = 'paystack' as const;
    const gatewayRef = String(body.gatewayRef || '').trim();
    const allowSandboxFlags = process.env.NODE_ENV !== 'production';
    const confirmSandbox = allowSandboxFlags && Boolean(body.confirmSandbox);

    if ((!orderId && !reservationId) || !gatewayRef) {
      return NextResponse.json({ error: 'orderId or reservationId and gatewayRef are required' }, { status: 400 });
    }
    if (orderId && reservationId) {
      return NextResponse.json({ error: 'Specify either orderId or reservationId, not both.' }, { status: 400 });
    }

    const db = await getDb();
    let businessId = '';
    let folioId = '';
    let expectedAmount = 0;
    let entityRef = '';
    let storedGatewayRef = '';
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
      storedGatewayRef = String(ord.gateway_ref || '').trim();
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
      storedGatewayRef = String(resv.gateway_ref || '').trim();
      expectedAmount = Number(resv.balance_due);
      entityRef = String(resv.booking_ref);
      const resCharge = (await db
        .prepare(`SELECT id FROM folio_charges WHERE folio_id = ? AND source_type = 'reservation' AND source_id = ? LIMIT 1`)
        .get(folioId, reservationId)) as { id: string } | undefined;
      folioChargeId = resCharge?.id || null;
    }

    // F-01A: Enforce strict gateway reference binding to this exact order/reservation and business
    const matchingVa = (await db
      .prepare(
        `SELECT id FROM virtual_payment_accounts
         WHERE transaction_ref = ? AND business_id = ?
           AND ((CAST(? AS TEXT) IS NOT NULL AND order_id = ?) OR (CAST(? AS TEXT) IS NOT NULL AND reservation_id = ?))
         LIMIT 1`
      )
      .get(gatewayRef, businessId, orderId, orderId, reservationId, reservationId)) as { id: string } | undefined;

    if (storedGatewayRef) {
      if (storedGatewayRef !== gatewayRef && !matchingVa) {
        return NextResponse.json(
          { error: 'Gateway reference does not match the transaction initialized for this record.' },
          { status: 403 }
        );
      }
    } else if (!matchingVa) {
      return NextResponse.json(
        { error: 'No online gateway reference is initialized for this order or reservation.' },
        { status: 400 }
      );
    }

    // Reject reference reuse across any other order, reservation, virtual account, payment, or subscription
    const foreignOrder = (await db
      .prepare(
        `SELECT id, business_id FROM orders
         WHERE (gateway_ref = ? OR order_ref = ?) AND (id != ? OR business_id != ?)
         LIMIT 1`
      )
      .get(gatewayRef, gatewayRef, orderId || '', businessId)) as { id: string; business_id: string } | undefined;
    if (foreignOrder) {
      return NextResponse.json(
        { error: 'Gateway reference belongs to another order and cannot be reused.' },
        { status: 409 }
      );
    }

    const foreignResv = (await db
      .prepare(
        `SELECT id, business_id FROM reservations
         WHERE (gateway_ref = ? OR booking_ref = ?) AND (id != ? OR business_id != ?)
         LIMIT 1`
      )
      .get(gatewayRef, gatewayRef, reservationId || '', businessId)) as { id: string; business_id: string } | undefined;
    if (foreignResv) {
      return NextResponse.json(
        { error: 'Gateway reference belongs to another reservation and cannot be reused.' },
        { status: 409 }
      );
    }

    const foreignSub = await db
      .prepare(`SELECT id FROM subscription_payments WHERE payment_ref = ? LIMIT 1`)
      .get(gatewayRef);
    if (foreignSub) {
      return NextResponse.json(
        { error: 'Gateway reference belongs to a platform subscription and cannot settle customer orders.' },
        { status: 403 }
      );
    }

    // F-01B: Unified idempotency pre-check across both verify route and webhook settlement
    const canonicalSyncKey = `gw-${provider}-${gatewayRef}`;
    const settlementEventKey = `bus_cust:${provider}:${gatewayRef}`;

    const existingEvent = (await db
      .prepare(`SELECT business_id, payload_json FROM payment_webhook_events WHERE event_key = ? LIMIT 1`)
      .get(settlementEventKey)) as { business_id: string | null; payload_json: string } | undefined;
    if (existingEvent) {
      const evMeta = safeJsonParse<Record<string, unknown>>(existingEvent.payload_json, {});
      const evData = (evMeta.data || evMeta) as Record<string, unknown>;
      const evSubMeta = (evData.metadata || evMeta) as Record<string, unknown>;
      const evFolioId = String(evSubMeta.folioId || evMeta.folioId || '');
      if (
        (existingEvent.business_id && existingEvent.business_id !== businessId) ||
        (evFolioId && folioId && evFolioId !== folioId)
      ) {
        return NextResponse.json(
          { error: 'Idempotency collision: gateway reference already belongs to another folio or business.' },
          { status: 409 }
        );
      }
      const existingSync = (await db
        .prepare(`SELECT server_entity_id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
        .get(businessId, canonicalSyncKey)) as { server_entity_id: string; response_json: string } | undefined;
      if (existingSync) {
        if (existingSync.server_entity_id !== folioId) {
          return NextResponse.json(
            { error: 'Idempotency collision: gateway reference already settled a different folio.' },
            { status: 409 }
          );
        }
        const prev = safeJsonParse<Record<string, unknown>>(existingSync.response_json, {});
        return NextResponse.json({
          verified: true,
          deduplicated: true,
          transactionStatus: 'successful',
          providerRef: gatewayRef,
          entityRef,
          ...prev,
        });
      }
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
      expectedMetadata: {
        scope: 'business_customer',
        businessId,
        orderId,
        reservationId,
      },
      confirmSandbox,
      simulatedSuccess: allowSandboxFlags ? body.simulatedSuccess : undefined,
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
      const txEvent = (await tx
        .prepare(`SELECT business_id, payload_json FROM payment_webhook_events WHERE event_key = ? LIMIT 1`)
        .get(settlementEventKey)) as { business_id: string | null; payload_json: string } | undefined;
      if (txEvent) {
        if (txEvent.business_id && txEvent.business_id !== businessId) {
          throw new Error('Idempotency collision across businesses.');
        }
        const txSync = (await tx
          .prepare(`SELECT server_entity_id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
          .get(businessId, canonicalSyncKey)) as { server_entity_id: string; response_json: string } | undefined;
        if (txSync) {
          if (txSync.server_entity_id !== folioId) {
            return { collisionError: true as const };
          }
          return { ...safeJsonParse<Record<string, unknown>>(txSync.response_json, {}), deduplicated: true as const };
        }
      }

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
        clientTxId: canonicalSyncKey,
      });

      const dupEventCheck = await tx
        .prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`)
        .get(settlementEventKey);
      if (!dupEventCheck) {
        await tx
          .prepare(
            `INSERT INTO payment_webhook_events (id, scope, provider, event_key, business_id, status, payload_json, processed_at)
             VALUES (?, 'business_customer', ?, ?, ?, 'processed', ?, ?)`
          )
          .run(
            newId('whe'),
            provider,
            settlementEventKey,
            businessId,
            JSON.stringify({
              source: 'customer_verify',
              businessId,
              folioId,
              orderId,
              reservationId,
              gatewayRef,
              providerRef: verification.providerRef,
              amount: applied.amountCollected,
              receiptNumber: applied.receiptNumber,
            }),
            nowIso()
          );
      }

      if (orderId) {
        await tx
          .prepare(`UPDATE orders SET gateway_ref = COALESCE(NULLIF(gateway_ref, ''), ?), gateway_provider = ?, updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(gatewayRef, paymentMethod, orderId, businessId);
      }
      if (reservationId) {
        await tx
          .prepare(`UPDATE reservations SET gateway_ref = COALESCE(NULLIF(gateway_ref, ''), ?), updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(gatewayRef, reservationId, businessId);
      }

      if (!('deduplicated' in applied && applied.deduplicated)) {
        await createNotification(tx, {
          businessId,
          recipientUserId: session.userId,
          recipientRole: 'customer',
          category: 'payment_confirmed',
          title: `Payment Confirmed: ${entityRef}`,
          message: `Verified ${paymentMethod.toUpperCase()} payment of ${expectedAmount} (Receipt ${applied.receiptNumber}).`,
          linkUrl: orderId ? '/customer?tab=orders' : '/customer?tab=bookings',
        });
      }

      return applied;
    });

    if ('collisionError' in settled && settled.collisionError) {
      return NextResponse.json(
        { error: 'Idempotency collision: gateway reference already settled a different folio.' },
        { status: 409 }
      );
    }

    if (!('deduplicated' in settled && settled.deduplicated)) {
      await sendPaymentConfirmationEmail({
        to: session.email,
        customerName: session.fullName,
        businessName: biz?.name || 'HOSPITALITY OS Partner',
        businessEmail: biz?.business_email || undefined,
        entityRef,
        receiptNumber: String((settled as { receiptNumber?: string }).receiptNumber || ''),
        amountPaid: expectedAmount,
        currency: biz?.currency || 'NGN',
        paymentMethod,
      });
    }

    return NextResponse.json({
      verified: true,
      transactionStatus: verification.status,
      mode: verification.mode,
      providerRef: verification.providerRef,
      receiptNumber: (settled as { receiptNumber?: string }).receiptNumber,
      balanceDue: (settled as { balanceDue?: number }).balanceDue,
      status: (settled as { status?: string }).status,
      deduplicated: Boolean((settled as { deduplicated?: boolean }).deduplicated),
      entityRef,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
