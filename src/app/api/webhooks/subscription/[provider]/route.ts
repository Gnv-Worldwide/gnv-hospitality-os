import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withTransaction } from '@/lib/db/client';
import { recordAuditLog } from '@/lib/domain/audit';
import { GatewayProviderId, getPaymentGatewayAdapter } from '@/lib/payments/providers';
import { activateOrRenewSubscriptionFromVerifiedPayment } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ provider: string }> }
) {
  try {
    const { provider: rawProvider } = await context.params;
    const provider = (
      rawProvider === 'flutterwave' ? 'flutterwave' : rawProvider === 'paystack' ? 'paystack' : null
    ) as GatewayProviderId | null;
    if (!provider) {
      return NextResponse.json({ error: 'Unsupported subscription webhook provider' }, { status: 400 });
    }

    const rawBody = await req.text();
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
    }

    // Use ONLY GNV platform gateway secret (never individual hotel/restaurant keys!)
    const secret =
      provider === 'paystack'
        ? process.env.GNV_PAYSTACK_WEBHOOK_SECRET ||
          process.env.GNV_PAYSTACK_SECRET_KEY ||
          process.env.PAYSTACK_SECRET_KEY ||
          ''
        : process.env.GNV_FLUTTERWAVE_WEBHOOK_SECRET ||
          process.env.GNV_FLUTTERWAVE_SECRET_KEY ||
          process.env.FLUTTERWAVE_SECRET_KEY ||
          '';

    const sigHeader =
      provider === 'paystack' ? req.headers.get('x-paystack-signature') : req.headers.get('verif-hash');

    const adapter = getPaymentGatewayAdapter(provider);
    if (!adapter.verifyWebhookSignature(rawBody, sigHeader, secret)) {
      return NextResponse.json({ error: 'Invalid GNV platform webhook signature' }, { status: 401 });
    }

    const dataObj = (payload.data || payload) as Record<string, unknown>;
    const meta = (dataObj.metadata || payload.meta || {}) as Record<string, unknown>;
    const reference = String(dataObj.reference || dataObj.tx_ref || payload.txRef || '');
    const eventName = String(payload.event || dataObj.status || '').toLowerCase();

    if (!reference) {
      return NextResponse.json({ error: 'Missing subscription payment reference' }, { status: 400 });
    }

    const db = await getDb();
    const payment = (await db
      .prepare(`SELECT * FROM subscription_payments WHERE payment_ref = ? LIMIT 1`)
      .get(reference)) as Record<string, unknown> | undefined;

    if (!payment) {
      return NextResponse.json({ error: 'GNV subscription payment record not found' }, { status: 404 });
    }

    const businessId = String(payment.business_id);
    const isSuccess =
      eventName === 'charge.success' ||
      eventName === 'charge.completed' ||
      String(dataObj.status || '').toLowerCase() === 'success' ||
      String(dataObj.status || '').toLowerCase() === 'successful';

    if (!isSuccess) {
      await db
        .prepare(`UPDATE subscription_payments SET status = 'failed', rejection_reason = ? WHERE id = ?`)
        .run(`Webhook status: ${eventName || 'failed'}`, String(payment.id));
      await recordAuditLog(db, {
        businessId,
        actorName: `GNV ${provider.toUpperCase()} Webhook`,
        action: 'subscription_webhook_not_successful',
        entityType: 'subscription_payment',
        entityId: String(payment.id),
        newValue: { reference, eventName },
      });
      return NextResponse.json({ received: true, paid: false });
    }

    const eventKey = `platform_subscription:${provider}:${reference}`;
    const already = await db.prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`).get(eventKey);
    if (already) {
      return NextResponse.json({ received: true, deduplicated: true });
    }

    const rawAmount = Number(dataObj.amount || 0);
    const paidAmount = provider === 'paystack' && rawAmount >= 100 && meta.amountInMajor !== true ? rawAmount / 100 : rawAmount;

    const activation = await withTransaction(async (tx) => {
      const doubleCheck = await tx
        .prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`)
        .get(eventKey);
      if (doubleCheck) {
        return { alreadyProcessed: true };
      }

      await tx
        .prepare(
          `INSERT INTO payment_webhook_events (id, scope, provider, event_key, business_id, status, payload_json, processed_at)
           VALUES (?, 'platform_subscription', ?, ?, ?, 'processed', ?, ?)`
        )
        .run(newId('whe'), provider, eventKey, businessId, rawBody.slice(0, 4000), nowIso());

      return activateOrRenewSubscriptionFromVerifiedPayment(tx, {
        invoiceId: String(payment.invoice_id),
        paymentId: String(payment.id),
        paymentRef: reference,
        provider,
        providerRef: String(dataObj.id || dataObj.flw_ref || reference),
        paidAmount,
        verifiedByName: `GNV ${provider.toUpperCase()} Signed Webhook`,
      });
    });

    return NextResponse.json({ received: true, paid: true, ...activation });
  } catch (err) {
    return handleApiError(err);
  }
}
