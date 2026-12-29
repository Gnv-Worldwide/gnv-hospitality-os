import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertGatewayActiveOrThrow, type GatewayProviderId } from '@/lib/payments/gateway-control';
import { getPaymentGatewayAdapter } from '@/lib/payments/providers';
import {
  activateOrRenewSubscriptionFromVerifiedPayment,
  resolvePlatformGatewayCredentials,
} from '@/lib/saas/subscriptions';
import { DEFAULT_WEBHOOK_MAX_BODY_BYTES, handleApiError, readBoundedRawBody } from '@/lib/utils/format';

function classifySubscriptionWebhookState(
  eventName: string,
  statusRaw: string
): 'successful' | 'refund_failed' | 'refunded' | 'abandoned' | 'pending' | 'failed' {
  const ev = eventName.toLowerCase();
  const st = statusRaw.toLowerCase();
  if (ev === 'refund.failed' || (ev.includes('refund') && st === 'failed')) {
    return 'refund_failed';
  }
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
    if (rawProvider !== 'paystack' && rawProvider !== 'flutterwave') {
      return NextResponse.json({ error: 'Unsupported subscription webhook provider.' }, { status: 400 });
    }
    const provider = rawProvider as GatewayProviderId;

    const rawBody = await readBoundedRawBody(req, DEFAULT_WEBHOOK_MAX_BODY_BYTES);
    const db = await getDb();
    await assertGatewayActiveOrThrow(db, provider, { channel: 'webhook_gnv_subscription' });

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
    }

    const dataObj = (payload.data || payload) as Record<string, unknown>;
    const meta = (dataObj.metadata || payload.meta || {}) as Record<string, unknown>;
    // Enforce Payment Ownership Rule immediately on untrusted metadata without touching DB or secrets
    if (String(meta.scope || '') === 'business_customer') {
      return NextResponse.json(
        { error: 'Payment ownership mismatch: Customer payment webhooks must target /api/webhooks/payments/[provider].' },
        { status: 400 }
      );
    }

    const runPlatLookup = async (exec: Awaited<ReturnType<typeof getDb>>) => {
      return resolvePlatformGatewayCredentials(exec, provider);
    };
    const creds =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction('gnv_subscription_webhook', runPlatLookup)
        : await runPlatLookup(db);
    const secret = creds.webhookSecret;

    const sigHeader =
      provider === 'flutterwave'
        ? req.headers.get('verif-hash')
        : req.headers.get('x-paystack-signature');

    const adapter = getPaymentGatewayAdapter(provider);
    if (!adapter.verifyWebhookSignature(rawBody, sigHeader, secret)) {
      return NextResponse.json({ error: 'Invalid GNV platform webhook signature' }, { status: 401 });
    }

    const reference = String(
      dataObj.reference || dataObj.transaction_reference || dataObj.tx_ref || payload.txRef || ''
    );
    const eventName = String(payload.event || dataObj.status || '').toLowerCase();

    if (!reference) {
      return NextResponse.json({ error: 'Missing subscription payment reference' }, { status: 400 });
    }

    const payment = (
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction('gnv_subscription_webhook', (exec) =>
            exec.prepare(`SELECT * FROM subscription_payments WHERE payment_ref = ? LIMIT 1`).get(reference)
          )
        : await db.prepare(`SELECT * FROM subscription_payments WHERE payment_ref = ? LIMIT 1`).get(reference)
    ) as Record<string, unknown> | undefined;

    if (!payment) {
      return NextResponse.json({ error: 'GNV subscription payment record not found' }, { status: 404 });
    }
    if (String(payment.provider) !== provider) {
      return NextResponse.json({ error: 'Payment provider does not match the subscription payment record.' }, { status: 400 });
    }

    const businessId = String(payment.business_id);
    const state = classifySubscriptionWebhookState(eventName, String(dataObj.status || ''));

    if (state === 'pending') {
      await withTenantTransaction(businessId, (tx) =>
        recordAuditLog(tx, {
          businessId,
          actorName: `GNV ${provider.toUpperCase()} Webhook`,
          action: 'subscription_webhook_pending',
          entityType: 'subscription_payment',
          entityId: String(payment.id),
          newValue: { reference, eventName, status: 'pending' },
        })
      );
      return NextResponse.json({ received: true, paid: false, status: 'pending' });
    }

    if (state === 'failed' || state === 'abandoned') {
      await withTenantTransaction(businessId, async (tx) => {
        await tx
          .prepare(
            `UPDATE subscription_payments
             SET status = 'failed', rejection_reason = ?
             WHERE id = ? AND status NOT IN ('paid', 'refunded')`
          )
          .run(`Webhook ${state.toUpperCase()}: ${eventName || state}`, String(payment.id));
        await tx
          .prepare(`UPDATE subscription_invoices SET status = 'failed' WHERE id = ? AND status = 'unpaid'`)
          .run(String(payment.invoice_id));
        await recordAuditLog(tx, {
          businessId,
          actorName: `GNV ${provider.toUpperCase()} Webhook`,
          action: `subscription_webhook_${state}`,
          entityType: 'subscription_payment',
          entityId: String(payment.id),
          newValue: { reference, eventName, status: state },
        });
      });
      return NextResponse.json({ received: true, paid: false, status: state });
    }

    if (state === 'refund_failed') {
      await withTenantTransaction(businessId, async (tx) => {
        const now = nowIso();
        await tx
          .prepare(
            `UPDATE subscription_refund_requests
             SET status = 'failed', provider_response_json = ?
             WHERE payment_id = ? AND status = 'processing'`
          )
          .run(JSON.stringify({ executionMode: 'gateway', gatewayExecuted: true, eventName, status: 'failed' }), String(payment.id));
        await recordAuditLog(tx, {
          businessId,
          actorName: `GNV ${provider.toUpperCase()} Webhook`,
          action: 'subscription_refund_webhook_failed',
          entityType: 'subscription_payment',
          entityId: String(payment.id),
          newValue: { reference, eventName, status: 'failed', timestamp: now },
        });
      });
      return NextResponse.json({ received: true, paid: false, status: 'refund_failed' });
    }

    if (state === 'refunded') {
      const providerRefundRef = String(dataObj.id || reference);
      const refundKey = `platform_subscription:${provider}:refund:${reference}:${providerRefundRef}`;
      const seenRefund = await withTenantTransaction(businessId, (tx) =>
        tx.prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`).get(refundKey)
      );
      if (seenRefund) {
        return NextResponse.json({ received: true, deduplicated: true, status: 'refunded' });
      }
      await withTenantTransaction(businessId, async (tx) => {
        const again = await tx.prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`).get(refundKey);
        if (again) return;
        const now = nowIso();
        const originalAmount = Math.abs(Number(payment.amount || 0));
        const rawWebhookMinor = Number(dataObj.amount || 0);
        const refundedMajor =
          Number.isFinite(rawWebhookMinor) && rawWebhookMinor > 0
            ? Math.min(originalAmount || rawWebhookMinor / 100, Math.round((rawWebhookMinor / 100 + Number.EPSILON) * 100) / 100)
            : originalAmount;
        const priorRefundRow = (await tx
          .prepare(
            `SELECT COALESCE(SUM(ABS(amount)), 0) AS already_refunded
             FROM platform_subscription_ledger
             WHERE payment_id = ? AND entry_type = 'refund'`
          )
          .get(String(payment.id))) as { already_refunded?: number } | undefined;
        const alreadyRefunded = Number(priorRefundRow?.already_refunded || 0);
        const isFullRefund = originalAmount <= 0 || alreadyRefunded + refundedMajor >= originalAmount - 0.01;
        await tx
          .prepare(
            `INSERT INTO payment_webhook_events
             (id, scope, provider, event_key, business_id, status, event_type, provider_event_id, signature_valid, payload_json, processed_at)
             VALUES (?, 'platform_subscription', ?, ?, ?, 'refunded', ?, ?, 1, ?, ?)`
          )
          .run(newId('whe'), provider, refundKey, businessId, eventName, providerRefundRef, rawBody.slice(0, 4000), now);

        // Transition matching pending gateway refund request(s) to completed
        const processingReq = (await tx
          .prepare(
            `SELECT id, refund_ref, refund_amount, revoke_licence, reason
             FROM subscription_refund_requests
             WHERE payment_id = ? AND status IN ('approved', 'processing')
             ORDER BY created_at DESC LIMIT 1`
          )
          .get(String(payment.id))) as
          | { id: string; refund_ref: string; refund_amount: number; revoke_licence: number; reason: string }
          | undefined;

        if (processingReq) {
          await tx
            .prepare(
              `UPDATE subscription_refund_requests
               SET status = 'completed', completed_at = ?, provider_refund_ref = COALESCE(provider_refund_ref, ?),
                   provider_response_json = ?
               WHERE id = ?`
            )
            .run(
              now,
              providerRefundRef,
              JSON.stringify({ executionMode: 'gateway', gatewayExecuted: true, providerStatus: 'processed', webhookEvent: eventName }),
              processingReq.id
            );
        }

        if (isFullRefund) {
          await tx
            .prepare(`UPDATE subscription_payments SET status = 'refunded', rejection_reason = 'Gateway refund processed' WHERE id = ?`)
            .run(String(payment.id));
          await tx
            .prepare(`UPDATE subscription_invoices SET status = 'refunded' WHERE id = ?`)
            .run(String(payment.invoice_id));
        }

        const existingLedgerRefund = await tx
          .prepare(
            `SELECT id FROM platform_subscription_ledger
             WHERE payment_id = ? AND entry_type = 'refund' AND (refund_ref = ? OR refund_ref = ?)
             LIMIT 1`
          )
          .get(String(payment.id), providerRefundRef, processingReq?.refund_ref || '');
        if (!existingLedgerRefund) {
          await tx
            .prepare(
              `INSERT INTO platform_subscription_ledger
               (id, invoice_ref, business_id, subscription_id, invoice_id, payment_id, plan_name, billing_period,
                entry_type, amount, currency, status, provider, payment_ref, refund_ref, reconciliation_status, notes, created_at)
               VALUES (?, ?, ?, ?, ?, ?, 'Paystack Gateway Refund', 'annual', 'refund', ?, ?, 'refunded', ?, ?, ?, 'matched', 'Gateway refund webhook processed', ?)`
            )
            .run(
              newId('psl'),
              `RFD-WHK-${reference}-${Date.now().toString(36)}`,
              businessId,
              payment.subscription_id ? String(payment.subscription_id) : null,
              String(payment.invoice_id),
              String(payment.id),
              -Math.abs(processingReq ? Number(processingReq.refund_amount || refundedMajor) : refundedMajor),
              String(payment.currency || 'NGN'),
              provider,
              reference,
              providerRefundRef,
              now
            );
        }
        const shouldRevoke = processingReq ? Number(processingReq.revoke_licence ?? 1) === 1 : true;
        if (payment.subscription_id && isFullRefund && shouldRevoke) {
          await tx
            .prepare(`UPDATE subscriptions SET status = 'cancelled', updated_at = ? WHERE id = ?`)
            .run(now, String(payment.subscription_id));
          await tx
            .prepare(`UPDATE licences SET status = 'cancelled', revoked_at = ?, revocation_reason = 'Gateway refund processed', updated_at = ? WHERE subscription_id = ?`)
            .run(now, now, String(payment.subscription_id));
        }
        await recordAuditLog(tx, {
          businessId,
          actorName: `GNV ${provider.toUpperCase()} Webhook`,
          action: 'subscription_webhook_refunded',
          entityType: 'subscription_payment',
          entityId: String(payment.id),
          newValue: { reference, providerRefundRef, amount: refundedMajor, fullRefund: isFullRefund },
        });
      });
      return NextResponse.json({ received: true, paid: false, status: 'refunded' });
    }

    const eventKey = `platform_subscription:${provider}:${reference}`;
    const already = (await withTenantTransaction(businessId, async (tx) => {
      const row = (await tx.prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`).get(eventKey)) as
        | { id: string }
        | undefined;
      if (row) {
        await tx
          .prepare(`UPDATE payment_webhook_events SET retry_count = COALESCE(retry_count, 0) + 1 WHERE id = ?`)
          .run(row.id);
      }
      return row;
    })) as { id: string } | undefined;
    if (already) {
      return NextResponse.json({ received: true, deduplicated: true, status: 'successful' });
    }

    const rawAmount = Number(dataObj.amount);
    const paidCurrency = String(dataObj.currency || '').trim().toUpperCase();
    if (!Number.isFinite(rawAmount) || rawAmount <= 0 || !paidCurrency) {
      return NextResponse.json({ error: 'Subscription webhook amount and currency are required.' }, { status: 400 });
    }
    const paidAmount = rawAmount / 100;

    const activation = await withTenantTransaction(businessId, async (tx) => {
      const doubleCheck = await tx
        .prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`)
        .get(eventKey);
      if (doubleCheck) {
        return { alreadyProcessed: true };
      }

      await tx
        .prepare(
          `INSERT INTO payment_webhook_events
           (id, scope, provider, event_key, business_id, status, event_type, provider_event_id, signature_valid, payload_json, processed_at)
           VALUES (?, 'platform_subscription', ?, ?, ?, 'processed', ?, ?, 1, ?, ?)`
        )
        .run(newId('whe'), provider, eventKey, businessId, eventName, String(dataObj.id || dataObj.flw_ref || reference), rawBody.slice(0, 4000), nowIso());

      return activateOrRenewSubscriptionFromVerifiedPayment(tx, {
        invoiceId: String(payment.invoice_id),
        paymentId: String(payment.id),
        paymentRef: reference,
        provider,
        providerRef: String(dataObj.id || dataObj.flw_ref || reference),
        paidAmount,
        paidCurrency,
        verifiedByName: `GNV ${provider.toUpperCase()} Signed Webhook`,
        deferExternalDispatch: true,
      });
    });

    const { deferredNotice, ...publicActivation } = activation as typeof activation & {
      deferredNotice?: import('@/lib/saas/notifications').DeferredSubscriptionNotice | null;
    };
    if (deferredNotice) {
      const { deliverDeferredSubscriptionNotice } = await import('@/lib/saas/notifications');
      await deliverDeferredSubscriptionNotice(db, deferredNotice);
    }

    return NextResponse.json({ received: true, paid: true, status: 'successful', ...publicActivation });
  } catch (err) {
    return handleApiError(err);
  }
}
