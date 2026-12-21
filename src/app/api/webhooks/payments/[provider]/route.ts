import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { decryptSecret } from '@/lib/auth/crypto';
import { applyPaymentToFolio, refundFolioPayment } from '@/lib/domain/folios';
import { createNotification, notifyManagement, recordAuditLog } from '@/lib/domain/audit';
import { GatewayConfigRow, GatewayProviderId, getPaymentGatewayAdapter } from '@/lib/payments/providers';
import { handleApiError } from '@/lib/utils/format';

function classifyBusinessWebhookEvent(
  eventName: string,
  statusRaw: string
): 'successful' | 'refunded' | 'abandoned' | 'pending' | 'failed' {
  const ev = eventName.toLowerCase();
  const st = statusRaw.toLowerCase();
  if (ev === 'refund.processed' || ev === 'charge.refunded' || ev === 'refund.successful' || st === 'refunded' || st === 'reversed') {
    return 'refunded';
  }
  if (ev === 'charge.success' || ev === 'charge.completed' || st === 'success' || st === 'successful') {
    return 'successful';
  }
  if (ev === 'charge.abandoned' || st === 'abandoned' || st === 'cancelled') {
    return 'abandoned';
  }
  if (ev === 'charge.pending' || st === 'pending' || st === 'ongoing' || st === 'queued') {
    return 'pending';
  }
  return 'failed';
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ provider: string }> }
) {
  try {
    const { provider: rawProvider } = await context.params;
    const provider = (rawProvider === 'paystack' ? 'paystack' : null) as GatewayProviderId | null;

    if (!provider) {
      return NextResponse.json({ error: 'Unsupported webhook provider. Only Paystack is supported.' }, { status: 400 });
    }

    const rawBody = await req.text();
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid webhook JSON payload' }, { status: 400 });
    }

    const db = await getDb();
    const dataObj = (payload.data || payload) as Record<string, unknown>;
    const meta = (dataObj.metadata || payload.meta || {}) as Record<string, unknown>;

    // Enforce Payment Ownership Rule: never process GNV platform subscriptions on tenant customer webhook!
    if (String(meta.scope || '') === 'gnv_subscription' || String(meta.scope || '') === 'platform_subscription') {
      return NextResponse.json(
        { error: 'Payment ownership mismatch: GNV subscription webhooks must be sent to /api/webhooks/subscription/[provider].' },
        { status: 400 }
      );
    }

    const reference = String(
      dataObj.reference || dataObj.tx_ref || dataObj.transaction_reference || payload.txRef || ''
    );
    const eventName = String(payload.event || dataObj.status || '').toLowerCase();

    let businessId = String(meta.businessId || '');
    let orderId: string | null = meta.orderId ? String(meta.orderId) : null;
    let reservationId: string | null = meta.reservationId ? String(meta.reservationId) : null;
    let folioId = String(meta.folioId || '');
    let virtualAccountId: string | null = null;

    if (!businessId && reference) {
      const ord = (await db
        .prepare(`SELECT id, business_id, folio_id FROM orders WHERE gateway_ref = ? OR order_ref = ? LIMIT 1`)
        .get(reference, reference)) as { id: string; business_id: string; folio_id: string | null } | undefined;
      if (ord) {
        businessId = ord.business_id;
        orderId = ord.id;
        folioId = ord.folio_id || '';
      } else {
        const resv = (await db
          .prepare(`SELECT id, business_id, folio_id FROM reservations WHERE gateway_ref = ? OR booking_ref = ? LIMIT 1`)
          .get(reference, reference)) as { id: string; business_id: string; folio_id: string | null } | undefined;
        if (resv) {
          businessId = resv.business_id;
          reservationId = resv.id;
          folioId = resv.folio_id || '';
        } else {
          const va = (await db
            .prepare(`SELECT id, business_id, folio_id, order_id, reservation_id FROM virtual_payment_accounts WHERE transaction_ref = ? LIMIT 1`)
            .get(reference)) as
            | { id: string; business_id: string; folio_id: string | null; order_id: string | null; reservation_id: string | null }
            | undefined;
          if (va) {
            businessId = va.business_id;
            folioId = va.folio_id || '';
            orderId = va.order_id;
            reservationId = va.reservation_id;
            virtualAccountId = va.id;
          }
        }
      }
    }

    if (!businessId) {
      return NextResponse.json({ error: 'Target business for webhook could not be resolved' }, { status: 404 });
    }

    // Verify metadata entity IDs strictly belong to `businessId` (never allow cross-tenant crediting)
    if (orderId) {
      const ordMatch = (await db
        .prepare(`SELECT id, business_id, folio_id FROM orders WHERE id = ? LIMIT 1`)
        .get(orderId)) as { id: string; business_id: string; folio_id: string | null } | undefined;
      if (!ordMatch || ordMatch.business_id !== businessId) {
        return NextResponse.json(
          { error: 'Cross-tenant webhook mismatch: order does not belong to target business.' },
          { status: 403 }
        );
      }
      if (!folioId && ordMatch.folio_id) folioId = ordMatch.folio_id;
    }
    if (reservationId) {
      const resMatch = (await db
        .prepare(`SELECT id, business_id, folio_id FROM reservations WHERE id = ? LIMIT 1`)
        .get(reservationId)) as { id: string; business_id: string; folio_id: string | null } | undefined;
      if (!resMatch || resMatch.business_id !== businessId) {
        return NextResponse.json(
          { error: 'Cross-tenant webhook mismatch: reservation does not belong to target business.' },
          { status: 403 }
        );
      }
      if (!folioId && resMatch.folio_id) folioId = resMatch.folio_id;
    }

    const config = (await db
      .prepare(`SELECT * FROM payment_provider_configs WHERE business_id = ? AND provider = ?`)
      .get(businessId, provider)) as GatewayConfigRow | undefined;

    // Strict tenant isolation: verify webhook signature ONLY against this business's own configured secret
    const secret =
      decryptSecret(config?.webhook_secret_encrypted) ||
      decryptSecret(config?.secret_key_encrypted) ||
      '';

    const sigHeader = req.headers.get('x-paystack-signature');

    const adapter = getPaymentGatewayAdapter(provider);
    if (!adapter.verifyWebhookSignature(rawBody, sigHeader, secret)) {
      return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
    }

    if (!reference) {
      return NextResponse.json({ error: 'Webhook transaction reference missing' }, { status: 400 });
    }

    const state = classifyBusinessWebhookEvent(eventName, String(dataObj.status || ''));

    // Non-settled webhook states: pending / failed / abandoned
    if (state === 'pending' || state === 'failed' || state === 'abandoned') {
      await withTenantTransaction(businessId, async (tx) => {
        const stateEventKey = `wh-${provider}-${state}-${reference}`;
        const seen = await tx
          .prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`)
          .get(stateEventKey);
        if (!seen) {
          await tx
            .prepare(
              `INSERT INTO payment_webhook_events (id, scope, provider, event_key, business_id, status, payload_json, processed_at)
               VALUES (?, 'business_customer', ?, ?, ?, ?, ?, ?)`
            )
            .run(newId('whe'), provider, stateEventKey, businessId, state, rawBody.slice(0, 4000), nowIso());
        }
        await recordAuditLog(tx, {
          businessId,
          actorName: `${provider.toUpperCase()} Webhook`,
          action: `webhook_payment_${state}`,
          entityType: 'payment',
          entityId: reference,
          newValue: { event: eventName, status: state },
        });
      });

      return NextResponse.json({ received: true, paid: false, status: state });
    }

    if (!folioId && orderId) {
      const ord = (await db.prepare(`SELECT folio_id FROM orders WHERE id = ? AND business_id = ?`).get(orderId, businessId)) as
        | { folio_id: string | null }
        | undefined;
      folioId = ord?.folio_id || '';
    }
    if (!folioId && reservationId) {
      const resv = (await db
        .prepare(`SELECT folio_id FROM reservations WHERE id = ? AND business_id = ?`)
        .get(reservationId, businessId)) as { folio_id: string | null } | undefined;
      folioId = resv?.folio_id || '';
    }

    if (!folioId) {
      return NextResponse.json({ error: 'Target customer folio not found' }, { status: 404 });
    }

    const rawAmount = Number(dataObj.amount || 0);
    const amountMajor = provider === 'paystack' && meta.amountInMajor !== true ? rawAmount / 100 : rawAmount;
    const webhookCurrency = String(dataObj.currency || '').trim().toUpperCase();

    if (webhookCurrency) {
      const bizCurrencyRow = (await db
        .prepare(`SELECT currency FROM businesses WHERE id = ? LIMIT 1`)
        .get(businessId)) as { currency: string } | undefined;
      const expectedCurrency = String(bizCurrencyRow?.currency || 'NGN').trim().toUpperCase();
      if (webhookCurrency !== expectedCurrency) {
        return NextResponse.json(
          { error: `Webhook currency mismatch: expected ${expectedCurrency}, got ${webhookCurrency}.` },
          { status: 400 }
        );
      }
    }

    // Refunded webhook state
    if (state === 'refunded') {
      const refundEventKey = `wh-${provider}-refund-${reference}`;
      const existingRefund = await db
        .prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`)
        .get(refundEventKey);
      if (existingRefund) {
        return NextResponse.json({ received: true, deduplicated: true, status: 'refunded' });
      }

      const refunded = await withTenantTransaction(businessId, async (tx) => {
        const again = await tx.prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`).get(refundEventKey);
        if (again) return { deduplicated: true, refundRef: '' };

        const folioRow = (await tx
          .prepare(`SELECT total_paid FROM customer_folios WHERE id = ? AND business_id = ?`)
          .get(folioId, businessId)) as { total_paid: number } | undefined;
        const maxRefundable = Number(folioRow?.total_paid || 0);
        const refundAmt = amountMajor > 0 ? Math.min(amountMajor, maxRefundable) : maxRefundable;

        let refundRef = '';
        if (refundAmt > 0.009) {
          const rf = await refundFolioPayment(tx, {
            businessId,
            folioId,
            paymentMethod: provider,
            amount: refundAmt,
            reason: `Gateway refund webhook (${provider.toUpperCase()} ${reference})`,
            actorUserId: null,
            actorName: `${provider.toUpperCase()} Verified Webhook`,
          });
          refundRef = rf.refundRef;
        }

        if (orderId) {
          await tx
            .prepare(`UPDATE orders SET payment_status = 'refunded', updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
            .run(orderId, businessId);
        }

        await tx
          .prepare(
            `INSERT INTO payment_webhook_events (id, scope, provider, event_key, business_id, status, payload_json, processed_at)
             VALUES (?, 'business_customer', ?, ?, ?, 'refunded', ?, ?)`
          )
          .run(newId('whe'), provider, refundEventKey, businessId, rawBody.slice(0, 4000), nowIso());

        return { deduplicated: false, refundRef };
      });

      return NextResponse.json({ received: true, paid: false, status: 'refunded', ...refunded });
    }

    // Successful settlement webhook
    if (!Number.isFinite(amountMajor) || amountMajor <= 0) {
      return NextResponse.json({ error: 'Invalid webhook payment amount' }, { status: 400 });
    }

    const idempotencyKey = `wh-${provider}-${reference}`;
    const already = (await db
      .prepare(`SELECT response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
      .get(businessId, idempotencyKey)) as { response_json: string } | undefined;

    if (already) {
      return NextResponse.json({
        received: true,
        deduplicated: true,
        transactionStatus: 'successful',
        ...JSON.parse(already.response_json),
      });
    }

    const settled = await withTenantTransaction(businessId, async (tx) => {
      const again = (await tx
        .prepare(`SELECT response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
        .get(businessId, idempotencyKey)) as { response_json: string } | undefined;
      if (again) {
        return { ...JSON.parse(again.response_json), deduplicated: true };
      }

      const folioRow = (await tx
        .prepare(`SELECT balance_due, customer_id FROM customer_folios WHERE id = ? AND business_id = ?`)
        .get(folioId, businessId)) as { balance_due: number; customer_id: string | null } | undefined;
      if (!folioRow) {
        return { alreadySettled: true };
      }
      if (Number(folioRow.balance_due) <= 0.01) {
        const resPayload = { alreadySettled: true, receiptNumber: '' };
        await tx
          .prepare(
            `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, response_json)
             VALUES (?, ?, ?, 'webhook_payment', ?, ?)`
          )
          .run(newId('syn'), businessId, idempotencyKey, folioId, JSON.stringify(resPayload));
        return resPayload;
      }

      const applyAmt = Math.min(Number(folioRow.balance_due), amountMajor);
      const payMethod = virtualAccountId ? 'virtual_account' : provider;

      const applied = await applyPaymentToFolio(tx, {
        businessId,
        folioId,
        payments: [{ method: payMethod, amount: applyAmt, providerRef: reference }],
        actorUserId: null,
        actorName: `${provider.toUpperCase()} Verified Webhook`,
        notes: `Authenticated ${provider} webhook settlement (${reference})`,
        clientTxId: idempotencyKey,
      });

      await tx
        .prepare(
          `INSERT INTO payment_webhook_events (id, scope, provider, event_key, business_id, status, payload_json, processed_at)
           VALUES (?, 'business_customer', ?, ?, ?, 'processed', ?, ?)`
        )
        .run(newId('whe'), provider, `bus_cust:${provider}:${reference}`, businessId, rawBody.slice(0, 4000), nowIso());

      if (orderId) {
        await tx
          .prepare(`UPDATE orders SET gateway_ref = ?, gateway_provider = ?, updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(reference, provider, orderId, businessId);
      }
      if (reservationId) {
        await tx
          .prepare(`UPDATE reservations SET gateway_ref = ?, updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(reference, reservationId, businessId);
      }
      if (virtualAccountId) {
        await tx
          .prepare(`UPDATE virtual_payment_accounts SET status = 'settled', settled_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(virtualAccountId, businessId);
      }
      if (config) {
        await tx
          .prepare(`UPDATE payment_provider_configs SET last_transaction_at = datetime('now') WHERE id = ?`)
          .run(config.id);
      }

      await notifyManagement(tx, businessId, {
        category: 'online_payment_verified',
        title: `Verified ${provider.toUpperCase()} Payment (${reference})`,
        message: `Customer payment of ${applyAmt} settled cleanly (Receipt ${applied.receiptNumber}).`,
        linkUrl: '/accountant',
      });

      if (folioRow.customer_id) {
        const cust = (await tx.prepare(`SELECT user_id FROM customers WHERE id = ?`).get(folioRow.customer_id)) as
          | { user_id: string | null }
          | undefined;
        if (cust?.user_id) {
          await createNotification(tx, {
            businessId,
            recipientUserId: cust.user_id,
            recipientRole: 'customer',
            category: 'payment_confirmed',
            title: `Webhook Payment Verified (${reference})`,
            message: `Your payment of ${applyAmt} has been confirmed (Receipt ${applied.receiptNumber}).`,
            linkUrl: '/customer?tab=orders',
          });
        }
      }

      return applied;
    });

    return NextResponse.json({
      received: true,
      deduplicated: false,
      transactionStatus: 'successful',
      ...settled,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
