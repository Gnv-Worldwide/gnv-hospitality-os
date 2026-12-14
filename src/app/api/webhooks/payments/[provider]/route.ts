import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTransaction } from '@/lib/db/client';
import { decryptSecret } from '@/lib/auth/crypto';
import { applyPaymentToFolio } from '@/lib/domain/folios';
import { createNotification, recordAuditLog } from '@/lib/domain/audit';
import { GatewayConfigRow, GatewayProviderId, getPaymentGatewayAdapter } from '@/lib/payments/providers';
import { handleApiError } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ provider: string }> }
) {
  try {
    const { provider: rawProvider } = await context.params;
    const provider = (rawProvider === 'flutterwave' ? 'flutterwave' : rawProvider === 'paystack' ? 'paystack' : null) as
      | GatewayProviderId
      | null;

    if (!provider) {
      return NextResponse.json({ error: 'Unsupported webhook provider' }, { status: 400 });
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
    const reference = String(dataObj.reference || dataObj.tx_ref || payload.txRef || '');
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

    if (!businessId) {
      return NextResponse.json({ error: 'Target business for webhook could not be resolved' }, { status: 404 });
    }

    const config = (await db
      .prepare(`SELECT * FROM payment_provider_configs WHERE business_id = ? AND provider = ?`)
      .get(businessId, provider)) as GatewayConfigRow | undefined;

    const secret =
      decryptSecret(config?.webhook_secret_encrypted) ||
      decryptSecret(config?.secret_key_encrypted) ||
      (provider === 'paystack' ? process.env.PAYSTACK_SECRET_KEY : process.env.FLUTTERWAVE_SECRET_KEY) ||
      '';

    const sigHeader =
      provider === 'paystack'
        ? req.headers.get('x-paystack-signature')
        : req.headers.get('verif-hash');

    const adapter = getPaymentGatewayAdapter(provider);
    if (!adapter.verifyWebhookSignature(rawBody, sigHeader, secret)) {
      return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
    }

    const isSuccess =
      eventName === 'charge.success' ||
      eventName === 'charge.completed' ||
      String(dataObj.status || '').toLowerCase() === 'success' ||
      String(dataObj.status || '').toLowerCase() === 'successful';

    if (!isSuccess) {
      await recordAuditLog(db, {
        businessId,
        actorName: `${provider.toUpperCase()} Webhook`,
        action: 'webhook_payment_not_successful',
        entityType: 'payment',
        entityId: reference || 'unknown',
        newValue: { event: eventName, status: dataObj.status || 'failed' },
      });
      return NextResponse.json({ received: true, paid: false });
    }

    if (!reference) {
      return NextResponse.json({ error: 'Webhook transaction reference missing' }, { status: 400 });
    }

    const idempotencyKey = `wh-${provider}-${reference}`;
    const already = (await db
      .prepare(`SELECT response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
      .get(businessId, idempotencyKey)) as { response_json: string } | undefined;

    if (already) {
      return NextResponse.json({ received: true, deduplicated: true, ...JSON.parse(already.response_json) });
    }

    const rawAmount = Number(dataObj.amount || 0);
    const amountMajor = provider === 'paystack' && rawAmount >= 100 && meta.amountInMajor !== true ? rawAmount / 100 : rawAmount;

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

    const settled = await withTransaction(async (tx) => {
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

      const applyAmt = Math.min(Number(folioRow.balance_due), amountMajor > 0 ? amountMajor : Number(folioRow.balance_due));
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

      if (orderId) {
        await tx
          .prepare(`UPDATE orders SET gateway_ref = ?, gateway_provider = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(reference, provider, orderId);
      }
      if (virtualAccountId) {
        await tx
          .prepare(`UPDATE virtual_payment_accounts SET status = 'settled', settled_at = datetime('now') WHERE id = ?`)
          .run(virtualAccountId);
      }
      if (config) {
        await tx
          .prepare(`UPDATE payment_provider_configs SET last_transaction_at = datetime('now') WHERE id = ?`)
          .run(config.id);
      }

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

    return NextResponse.json({ received: true, deduplicated: false, ...settled });
  } catch (err) {
    return handleApiError(err);
  }
}
