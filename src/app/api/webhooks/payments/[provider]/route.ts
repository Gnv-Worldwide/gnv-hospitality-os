import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import { decryptSecret } from '@/lib/auth/crypto';
import { applyPaymentToFolio, refundFolioPayment } from '@/lib/domain/folios';
import { createNotification, notifyManagement, recordAuditLog } from '@/lib/domain/audit';
import { assertGatewayActiveOrThrow, type GatewayProviderId } from '@/lib/payments/gateway-control';
import { GatewayConfigRow, getPaymentGatewayAdapter } from '@/lib/payments/providers';
import { DEFAULT_WEBHOOK_MAX_BODY_BYTES, handleApiError, readBoundedRawBody, roundMoney, safeJsonParse } from '@/lib/utils/format';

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
    if (rawProvider !== 'paystack' && rawProvider !== 'flutterwave') {
      return NextResponse.json({ error: 'Unsupported webhook provider.' }, { status: 400 });
    }
    const provider = rawProvider as GatewayProviderId;

    const rawBody = await readBoundedRawBody(req, DEFAULT_WEBHOOK_MAX_BODY_BYTES);
    const db = await getDb();
    await assertGatewayActiveOrThrow(db, provider, { channel: 'webhook_business_customer' });

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid webhook JSON payload' }, { status: 400 });
    }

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

    const resolveWebhookTarget = async (exec: Awaited<ReturnType<typeof getDb>>) => {
      let bizId = String(meta.businessId || '');
      let oId: string | null = meta.orderId ? String(meta.orderId) : null;
      let rId: string | null = meta.reservationId ? String(meta.reservationId) : null;
      let fId = String(meta.folioId || '');
      let vaId: string | null = null;

      if (!bizId && reference) {
        const ord = (await exec
          .prepare(`SELECT id, business_id, folio_id FROM orders WHERE gateway_ref = ? OR order_ref = ? LIMIT 1`)
          .get(reference, reference)) as { id: string; business_id: string; folio_id: string | null } | undefined;
        if (ord) {
          bizId = ord.business_id;
          oId = ord.id;
          fId = ord.folio_id || '';
        } else {
          const resv = (await exec
            .prepare(`SELECT id, business_id, folio_id FROM reservations WHERE gateway_ref = ? OR booking_ref = ? LIMIT 1`)
            .get(reference, reference)) as { id: string; business_id: string; folio_id: string | null } | undefined;
          if (resv) {
            bizId = resv.business_id;
            rId = resv.id;
            fId = resv.folio_id || '';
          } else {
            const va = (await exec
              .prepare(`SELECT id, business_id, folio_id, order_id, reservation_id FROM virtual_payment_accounts WHERE transaction_ref = ? LIMIT 1`)
              .get(reference)) as
              | { id: string; business_id: string; folio_id: string | null; order_id: string | null; reservation_id: string | null }
              | undefined;
            if (va) {
              bizId = va.business_id;
              fId = va.folio_id || '';
              oId = va.order_id;
              rId = va.reservation_id;
              vaId = va.id;
            }
          }
        }
      }

      if (!bizId) {
        return { missingBusiness: true as const };
      }

      const cfg = (await exec
        .prepare(`SELECT * FROM payment_provider_configs WHERE business_id = ? AND provider = ?`)
        .get(bizId, provider)) as GatewayConfigRow | undefined;

      return { bizId, oId, rId, fId, vaId, cfg };
    };

    const resolvedTarget =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction('gnv_payment_webhook', resolveWebhookTarget)
        : await resolveWebhookTarget(db);

    if ('missingBusiness' in resolvedTarget) {
      return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
    }
    const businessId = resolvedTarget.bizId;
    const orderId = resolvedTarget.oId;
    const reservationId = resolvedTarget.rId;
    let folioId = resolvedTarget.fId;
    const virtualAccountId = resolvedTarget.vaId;
    const config = resolvedTarget.cfg;

    // Strict tenant isolation: verify webhook signature ONLY against this business's own configured secret BEFORE any cross-tenant ID diagnostics
    const secret =
      decryptSecret(config?.webhook_secret_encrypted) ||
      decryptSecret(config?.secret_key_encrypted) ||
      '';

    const sigHeader =
      provider === 'flutterwave'
        ? req.headers.get('verif-hash')
        : req.headers.get('x-paystack-signature');

    const adapter = getPaymentGatewayAdapter(provider);
    if (!adapter.verifyWebhookSignature(rawBody, sigHeader, secret)) {
      return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
    }

    if (orderId || reservationId) {
      const linkCheck = await withTenantTransaction(businessId, async (tx) => {
        let nextFolioId = folioId;
        if (orderId) {
          const ordMatch = (await tx
            .prepare(`SELECT id, business_id, folio_id FROM orders WHERE id = ? LIMIT 1`)
            .get(orderId)) as { id: string; business_id: string; folio_id: string | null } | undefined;
          if (!ordMatch || ordMatch.business_id !== businessId) {
            return {
              error: 'Cross-tenant webhook mismatch: order does not belong to target business.',
              status: 403 as const,
            };
          }
          if (!nextFolioId && ordMatch.folio_id) nextFolioId = ordMatch.folio_id;
        }
        if (reservationId) {
          const resMatch = (await tx
            .prepare(`SELECT id, business_id, folio_id FROM reservations WHERE id = ? LIMIT 1`)
            .get(reservationId)) as { id: string; business_id: string; folio_id: string | null } | undefined;
          if (!resMatch || resMatch.business_id !== businessId) {
            return {
              error: 'Cross-tenant webhook mismatch: reservation does not belong to target business.',
              status: 403 as const,
            };
          }
          if (!nextFolioId && resMatch.folio_id) nextFolioId = resMatch.folio_id;
        }
        return { nextFolioId };
      });
      if ('error' in linkCheck && linkCheck.error) {
        return NextResponse.json({ error: linkCheck.error }, { status: linkCheck.status });
      }
      folioId = linkCheck.nextFolioId || folioId;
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

        if (state === 'failed' && eventName.startsWith('refund.')) {
          const providerRefundId = String(dataObj.id || reference || '');
          const pendingRefund = providerRefundId
            ? ((await tx
                .prepare(
                  `SELECT id, client_tx_id FROM payments
                   WHERE business_id = ? AND payment_type = 'refund' AND status = 'pending' AND provider_ref = ?
                   LIMIT 1`
                )
                .get(businessId, providerRefundId)) as { id: string; client_tx_id: string | null } | undefined)
            : undefined;
          if (pendingRefund) {
            await tx
              .prepare(
                `UPDATE payments SET status = 'failed', reconciliation_status = 'failed' WHERE id = ? AND business_id = ? AND status = 'pending'`
              )
              .run(pendingRefund.id, businessId);
            if (pendingRefund.client_tx_id) {
              const sr = (await tx
                .prepare(`SELECT id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
                .get(businessId, pendingRefund.client_tx_id)) as { id: string; response_json: string } | undefined;
              if (sr) {
                const prev = safeJsonParse<Record<string, unknown>>(sr.response_json, {});
                await tx
                  .prepare(`UPDATE sync_receipts SET status = 'failed', response_json = ? WHERE id = ?`)
                  .run(JSON.stringify({ ...prev, providerStatus: 'failed' }), sr.id);
              }
            }
          }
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

    const tenantPreCheck = await withTenantTransaction(businessId, async (tx) => {
      let resolvedFolioId = folioId;
      if (!resolvedFolioId && orderId) {
        const ord = (await tx.prepare(`SELECT folio_id FROM orders WHERE id = ? AND business_id = ?`).get(orderId, businessId)) as
          | { folio_id: string | null }
          | undefined;
        resolvedFolioId = ord?.folio_id || '';
      }
      if (!resolvedFolioId && reservationId) {
        const resv = (await tx
          .prepare(`SELECT folio_id FROM reservations WHERE id = ? AND business_id = ?`)
          .get(reservationId, businessId)) as { folio_id: string | null } | undefined;
        resolvedFolioId = resv?.folio_id || '';
      }
      if (!resolvedFolioId) {
        return { error: 'Target customer folio not found', status: 404 as const };
      }

      const webhookCurrency = String(dataObj.currency || '').trim().toUpperCase();
      if (state === 'successful' && !webhookCurrency && process.env.NODE_ENV === 'production') {
        return { error: 'Webhook payment currency is required for settlement.', status: 400 as const };
      }
      if (webhookCurrency) {
        const bizCurrencyRow = (await tx
          .prepare(`SELECT currency FROM businesses WHERE id = ? LIMIT 1`)
          .get(businessId)) as { currency: string } | undefined;
        const expectedCurrency = String(bizCurrencyRow?.currency || 'NGN').trim().toUpperCase();
        if (webhookCurrency !== expectedCurrency) {
          return {
            error: `Webhook currency mismatch: expected ${expectedCurrency}, got ${webhookCurrency}.`,
            status: 400 as const,
          };
        }
      }

      if (state === 'refunded') {
        const providerRefundIdPre = String(dataObj.id || reference || '');
        const rKey = `wh-${provider}-refund-${reference}-${providerRefundIdPre || Math.round(Number(dataObj.amount || 0))}`;
        const existingRefund = await tx
          .prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`)
          .get(rKey);
        if (existingRefund) {
          return {
            earlyJson: { received: true, deduplicated: true, status: 'refunded' },
          };
        }
      }

      return { ok: true as const, resolvedFolioId };
    });

    if (!('ok' in tenantPreCheck) || !tenantPreCheck.ok) {
      if ('earlyJson' in tenantPreCheck && tenantPreCheck.earlyJson) {
        return NextResponse.json(tenantPreCheck.earlyJson);
      }
      return NextResponse.json({ error: tenantPreCheck.error }, { status: tenantPreCheck.status });
    }
    folioId = tenantPreCheck.resolvedFolioId;

    const rawAmount = Number(dataObj.amount || 0);
    if (!Number.isFinite(rawAmount) || rawAmount < 0) {
      return NextResponse.json({ error: 'Invalid webhook payment amount' }, { status: 400 });
    }
    const amountMajor = provider === 'paystack' ? rawAmount / 100 : rawAmount;

    // Refunded webhook state
    if (state === 'refunded') {
      const refundEventKey = `wh-${provider}-refund-${reference}-${String(dataObj.id || reference || Math.round(rawAmount))}`;

      const refunded = await withTenantTransaction(businessId, async (tx) => {
        const again = await tx.prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`).get(refundEventKey);
        if (again) return { deduplicated: true, refundRef: '' };

        const folioRow = (await tx
          .prepare(`SELECT total_paid FROM customer_folios WHERE id = ? AND business_id = ?`)
          .get(folioId, businessId)) as { total_paid: number } | undefined;
        const maxRefundable = Number(folioRow?.total_paid || 0);
        const refundAmt = amountMajor > 0 ? Math.min(amountMajor, maxRefundable) : maxRefundable;

        const preOrdRow = orderId
          ? ((await tx
              .prepare(`SELECT amount_paid, total_amount FROM orders WHERE id = ? AND business_id = ?`)
              .get(orderId, businessId)) as { amount_paid: number; total_amount: number } | undefined)
          : undefined;

        const providerRefundId = String(dataObj.id || reference || '');
        const alreadyCompleted = providerRefundId
          ? ((await tx
              .prepare(
                `SELECT id, payment_ref FROM payments
                 WHERE business_id = ? AND folio_id = ? AND payment_type = 'refund' AND status = 'completed' AND provider_ref = ?
                 LIMIT 1`
              )
              .get(businessId, folioId, providerRefundId)) as { id: string; payment_ref: string } | undefined)
          : undefined;

        const matchingPending = !alreadyCompleted
          ? ((await tx
              .prepare(
                `SELECT id, client_tx_id, amount FROM payments
                 WHERE business_id = ? AND folio_id = ? AND payment_type = 'refund' AND status = 'pending'
                   AND (provider_ref = ? OR ABS(amount - ?) < 0.05)
                 ORDER BY created_at DESC LIMIT 1`
              )
              .get(businessId, folioId, providerRefundId, refundAmt)) as
              | { id: string; client_tx_id: string | null; amount: number }
              | undefined)
          : undefined;

        let refundRef = alreadyCompleted?.payment_ref || '';
        if (!alreadyCompleted && refundAmt > 0.009) {
          const rf = await refundFolioPayment(tx, {
            businessId,
            folioId,
            paymentMethod: provider,
            amount: matchingPending ? Number(matchingPending.amount) : refundAmt,
            reason: `Gateway refund webhook (${provider.toUpperCase()} ${reference})`,
            providerRef: providerRefundId,
            existingPendingPaymentId: matchingPending?.id || null,
            actorUserId: null,
            actorName: `${provider.toUpperCase()} Verified Webhook`,
          });
          refundRef = rf.refundRef;

          if (matchingPending?.client_tx_id) {
            const syncRow = (await tx
              .prepare(`SELECT id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
              .get(businessId, matchingPending.client_tx_id)) as { id: string; response_json: string } | undefined;
            if (syncRow) {
              const prevMeta = safeJsonParse<Record<string, unknown>>(syncRow.response_json, {});
              await tx
                .prepare(`UPDATE sync_receipts SET status = 'committed', response_json = ? WHERE id = ?`)
                .run(
                  JSON.stringify({ ...prevMeta, providerStatus: 'processed', finalResult: rf }),
                  syncRow.id
                );
            }
          }
        }

        if (orderId && preOrdRow) {
          const postOrdRow = (await tx
            .prepare(`SELECT amount_paid, total_amount FROM orders WHERE id = ? AND business_id = ?`)
            .get(orderId, businessId)) as { amount_paid: number; total_amount: number } | undefined;
          // Fallback only if refundFolioPayment did not already decrement this order via folio_charges
          if (postOrdRow && Math.abs(Number(postOrdRow.amount_paid || 0) - Number(preOrdRow.amount_paid || 0)) < 0.01) {
            const nextPaid = roundMoney(Math.max(0, Number(preOrdRow.amount_paid || 0) - refundAmt));
            const nextStatus =
              nextPaid <= 0.01
                ? 'refunded'
                : nextPaid + 0.01 >= Number(preOrdRow.total_amount || 0)
                  ? 'paid'
                  : 'partial';
            await tx
              .prepare(`UPDATE orders SET amount_paid = ?, payment_status = ?, updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
              .run(nextPaid, nextStatus, orderId, businessId);
          }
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

    const idempotencyKey = `gw-${provider}-${reference}`;
    const settlementEventKey = `bus_cust:${provider}:${reference}`;
    const preSettled = await withTenantTransaction(businessId, async (tx) => {
      const alreadyEvent = (await tx
        .prepare(`SELECT business_id, payload_json FROM payment_webhook_events WHERE event_key = ? LIMIT 1`)
        .get(settlementEventKey)) as { business_id: string | null; payload_json: string } | undefined;
      if (alreadyEvent) {
        if (alreadyEvent.business_id && alreadyEvent.business_id !== businessId) {
          return {
            error: 'Idempotency collision: webhook reference already belongs to another business.',
            status: 409 as const,
          };
        }
        const evData = safeJsonParse<Record<string, unknown>>(alreadyEvent.payload_json, {});
        const evFolioId = String((evData.data as Record<string, unknown> | undefined)?.folioId || evData.folioId || '');
        if (evFolioId && evFolioId !== folioId) {
          return {
            error: 'Idempotency collision: webhook reference already settled a different folio.',
            status: 409 as const,
          };
        }
      }

      const already = (await tx
        .prepare(`SELECT server_entity_id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
        .get(businessId, idempotencyKey)) as { server_entity_id: string; response_json: string } | undefined;

      if (already) {
        if (already.server_entity_id !== folioId) {
          return {
            error: 'Idempotency collision: gateway reference already settled a different folio.',
            status: 409 as const,
          };
        }
        return {
          earlyJson: {
            received: true,
            deduplicated: true,
            transactionStatus: 'successful',
            ...safeJsonParse<Record<string, unknown>>(already.response_json, {}),
          },
        };
      }
      if (alreadyEvent) {
        const evData = safeJsonParse<Record<string, unknown>>(alreadyEvent.payload_json, {});
        return {
          earlyJson: {
            received: true,
            deduplicated: true,
            transactionStatus: 'successful',
            receiptNumber: evData.receiptNumber || '',
          },
        };
      }
      return null;
    });

    if (preSettled && 'error' in preSettled && preSettled.error) {
      return NextResponse.json({ error: preSettled.error }, { status: preSettled.status });
    }
    if (preSettled && 'earlyJson' in preSettled && preSettled.earlyJson) {
      return NextResponse.json(preSettled.earlyJson);
    }

    const settled = await withTenantTransaction(businessId, async (tx) => {
      const againEvent = (await tx
        .prepare(`SELECT business_id, payload_json FROM payment_webhook_events WHERE event_key = ? LIMIT 1`)
        .get(settlementEventKey)) as { business_id: string | null; payload_json: string } | undefined;
      if (againEvent && againEvent.business_id && againEvent.business_id !== businessId) {
        return { collisionError: true as const };
      }
      const again = (await tx
        .prepare(`SELECT server_entity_id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
        .get(businessId, idempotencyKey)) as { server_entity_id: string; response_json: string } | undefined;
      if (again) {
        if (again.server_entity_id !== folioId) {
          return { collisionError: true as const };
        }
        return { ...safeJsonParse<Record<string, unknown>>(again.response_json, {}), deduplicated: true as const };
      }
      if (againEvent) {
        const evData = safeJsonParse<Record<string, unknown>>(againEvent.payload_json, {});
        const evFolioId = String((evData.data as Record<string, unknown> | undefined)?.folioId || evData.folioId || '');
        if (evFolioId && evFolioId !== folioId) {
          return { collisionError: true as const };
        }
        return { deduplicated: true as const, receiptNumber: String(evData.receiptNumber || '') };
      }

      const folioRow = (await tx
        .prepare(`SELECT balance_due, customer_id FROM customer_folios WHERE id = ? AND business_id = ?`)
        .get(folioId, businessId)) as { balance_due: number; customer_id: string | null } | undefined;
      if (!folioRow) {
        return { alreadySettled: true };
      }
      if (Number(folioRow.balance_due) <= 0.01) {
        const resPayload = { alreadySettled: true, duplicateOrOverpayment: amountMajor > 0.01, amountMajor, receiptNumber: '' };
        await tx
          .prepare(
            `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, response_json)
             VALUES (?, ?, ?, 'webhook_payment', ?, ?)`
          )
          .run(newId('syn'), businessId, idempotencyKey, folioId, JSON.stringify(resPayload));
        await tx
          .prepare(
            `INSERT INTO payment_webhook_events (id, scope, provider, event_key, business_id, status, payload_json, processed_at)
             VALUES (?, 'business_customer', ?, ?, ?, 'processed_already_settled', ?, ?)`
          )
          .run(
            newId('whe'),
            provider,
            settlementEventKey,
            businessId,
            JSON.stringify({ source: 'paystack_webhook', folioId, reference, amountMajor, alreadySettled: true }),
            nowIso()
          );
        if (amountMajor > 0.01) {
          await recordAuditLog(tx, {
            businessId,
            actorName: `${provider.toUpperCase()} Verified Webhook`,
            action: 'webhook_late_or_overpayment_alert',
            entityType: 'customer_folio',
            entityId: folioId,
            newValue: { reference, amountMajor, balanceDue: Number(folioRow.balance_due) },
          });
          await notifyManagement(tx, businessId, {
            category: 'online_payment_alert',
            title: `Duplicate/Late ${provider.toUpperCase()} Payment (${reference})`,
            message: `Received ${amountMajor} on already settled folio (${folioId}). Review for refund/reconciliation.`,
            linkUrl: '/accountant',
          });
        }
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
        .run(
          newId('whe'),
          provider,
          settlementEventKey,
          businessId,
          JSON.stringify({
            source: 'paystack_webhook',
            businessId,
            folioId,
            orderId,
            reservationId,
            reference,
            amount: applyAmt,
            receiptNumber: applied.receiptNumber,
          }),
          nowIso()
        );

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

    if ('collisionError' in settled && settled.collisionError) {
      return NextResponse.json(
        { error: 'Idempotency collision: gateway reference already settled a different folio.' },
        { status: 409 }
      );
    }

    return NextResponse.json({
      received: true,
      deduplicated: Boolean((settled as { deduplicated?: boolean }).deduplicated),
      transactionStatus: 'successful',
      ...settled,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
