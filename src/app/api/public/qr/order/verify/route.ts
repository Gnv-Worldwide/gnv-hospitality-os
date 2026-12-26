import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { notifyManagement, recordAuditLog } from '@/lib/domain/audit';
import { applyPaymentToFolio } from '@/lib/domain/folios';
import { verifyPaymentWithProvider } from '@/lib/payments/providers';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import { handleApiError, parseBoundedJson, safeJsonParse } from '@/lib/utils/format';

/**
 * Verifies a QR guest's Paystack payment strictly bound to both the valid QR token
 * (table/room -> business & branch) AND the order's server-issued gateway_ref.
 */
export async function POST(req: NextRequest) {
  try {
    if (!(await checkRequestRateLimit(req, 'qrverify', 40, 60_000)).allowed) {
      return NextResponse.json({ error: 'Too many verification attempts. Please wait a moment.' }, { status: 429 });
    }

    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);
    const qrToken = String(body.qrToken || '').trim();
    const orderId = String(body.orderId || '').trim();
    const submittedRef = String(body.gatewayRef || '').trim();
    if (!qrToken || !orderId || !submittedRef) {
      return NextResponse.json({ error: 'qrToken, orderId, and gatewayRef are required.' }, { status: 400 });
    }

    const db = await getDb();
    let targetType: 'table' | 'room' | null = null;
    let targetRow: { id: string; business_id: string; branch_id: string } | undefined;

    if (db.dialect === 'postgres') {
      const qrTarget = (await db
        .prepare(`SELECT * FROM public.public_resolve_qr_target(?)`)
        .get(qrToken)) as
        | { kind: 'table' | 'room'; target_id: string; business_id: string; branch_id: string }
        | undefined;
      if (qrTarget) {
        targetType = qrTarget.kind;
        targetRow = {
          id: qrTarget.target_id,
          business_id: qrTarget.business_id,
          branch_id: qrTarget.branch_id,
        };
      }
    } else {
      const tbl = (await db
        .prepare(
          `SELECT t.id, t.business_id, t.branch_id
           FROM tables t JOIN businesses b ON b.id = t.business_id
           WHERE t.qr_token = ? AND b.status = 'active'`
        )
        .get(qrToken)) as { id: string; business_id: string; branch_id: string } | undefined;
      if (tbl) {
        targetType = 'table';
        targetRow = tbl;
      } else {
        const rm = (await db
          .prepare(
            `SELECT r.id, r.business_id, r.branch_id
             FROM rooms r JOIN businesses b ON b.id = r.business_id
             WHERE r.qr_token = ? AND r.is_active = 1 AND b.status = 'active'`
          )
          .get(qrToken)) as { id: string; business_id: string; branch_id: string } | undefined;
        if (rm) {
          targetType = 'room';
          targetRow = rm;
        }
      }
    }

    if (!targetRow || !targetType) {
      return NextResponse.json({ error: 'Invalid or expired QR code.' }, { status: 404 });
    }
    const businessId = targetRow.business_id;

    const orderMeta = await withTenantTransaction(businessId, async (tx) => {
      await assertSubscriptionAccess(tx, businessId);
      const ord = (await tx
        .prepare(
          `SELECT id, branch_id, order_ref, folio_id, table_id, room_id, total_amount, amount_paid, payment_status, gateway_ref
           FROM orders
           WHERE id = ? AND business_id = ? LIMIT 1`
        )
        .get(orderId, businessId)) as
        | {
            id: string;
            branch_id: string;
            order_ref: string;
            folio_id: string | null;
            table_id: string | null;
            room_id: string | null;
            total_amount: number;
            amount_paid: number;
            payment_status: string;
            gateway_ref: string | null;
          }
        | undefined;
      if (!ord) return { error: 'QR order not found', status: 404 as const };
      const matchesTarget =
        (targetType === 'table' && ord.table_id === targetRow!.id) ||
        (targetType === 'room' && ord.room_id === targetRow!.id);
      if (!matchesTarget || String(ord.branch_id) !== targetRow!.branch_id) {
        return { error: 'QR token does not authorize this order.', status: 403 as const };
      }
      if (!ord.gateway_ref || String(ord.gateway_ref) !== submittedRef) {
        return { error: 'Payment reference does not match this QR order.', status: 400 as const };
      }
      if (String(ord.payment_status) === 'paid') {
        return { alreadyPaid: true as const, orderRef: ord.order_ref };
      }
      const biz = (await tx.prepare(`SELECT currency FROM businesses WHERE id = ?`).get(businessId)) as {
        currency: string;
      };
      return {
        ok: true as const,
        orderRef: ord.order_ref,
        folioId: String(ord.folio_id || ''),
        expectedAmount: Math.max(0, Number(ord.total_amount || 0) - Number(ord.amount_paid || 0)),
        currency: String(biz?.currency || 'NGN'),
      };
    });

    if ('error' in orderMeta && orderMeta.error) {
      return NextResponse.json({ error: orderMeta.error }, { status: orderMeta.status });
    }
    if ('alreadyPaid' in orderMeta && orderMeta.alreadyPaid) {
      return NextResponse.json({ verified: true, deduplicated: true, entityRef: orderMeta.orderRef });
    }
    if (!orderMeta.folioId || orderMeta.expectedAmount <= 0.01) {
      return NextResponse.json({ error: 'Order has no remaining online balance due.' }, { status: 400 });
    }

    const allowSandboxFlags = process.env.NODE_ENV !== 'production';
    const verification = await verifyPaymentWithProvider(db, {
      businessId,
      provider: 'paystack',
      reference: submittedRef,
      expectedAmount: orderMeta.expectedAmount,
      expectedCurrency: orderMeta.currency,
      expectedMetadata: {
        scope: 'business_customer',
        businessId,
        orderId,
      },
      confirmSandbox: allowSandboxFlags && body.confirmSandbox === true,
      simulatedSuccess: allowSandboxFlags ? (body.simulatedSuccess as boolean | undefined) : undefined,
    });

    if (!verification.verified) {
      return NextResponse.json(
        { verified: false, transactionStatus: verification.status, error: verification.message },
        { status: verification.status === 'pending' ? 202 : 402 }
      );
    }

    const canonicalSyncKey = `gw-paystack-${submittedRef}`;
    const settlementEventKey = `bus_cust:paystack:${submittedRef}`;

    const settled = await withTenantTransaction(businessId, async (tx) => {
      const existingEvent = (await tx
        .prepare(`SELECT business_id, payload_json FROM payment_webhook_events WHERE event_key = ? LIMIT 1`)
        .get(settlementEventKey)) as { business_id: string | null; payload_json: string } | undefined;
      if (existingEvent) {
        if (existingEvent.business_id && existingEvent.business_id !== businessId) {
          return {
            collisionError: 'Idempotency collision: gateway reference already belongs to another business.',
            status: 409 as const,
          };
        }
        const evMeta = safeJsonParse<Record<string, unknown>>(existingEvent.payload_json, {});
        const evData = (evMeta.data || evMeta) as Record<string, unknown>;
        const evSubMeta = (evData.metadata || evMeta) as Record<string, unknown>;
        const evFolioId = String(evSubMeta.folioId || evMeta.folioId || '');
        if (evFolioId && evFolioId !== orderMeta.folioId) {
          return {
            collisionError: 'Idempotency collision: gateway reference already settled a different folio.',
            status: 409 as const,
          };
        }
        const existingSyncFromEvent = (await tx
          .prepare(`SELECT server_entity_id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
          .get(businessId, canonicalSyncKey)) as { server_entity_id: string; response_json: string } | undefined;
        if (existingSyncFromEvent) {
          if (existingSyncFromEvent.server_entity_id !== orderMeta.folioId) {
            return {
              collisionError: 'Idempotency collision: gateway reference already settled a different folio.',
              status: 409 as const,
            };
          }
          return {
            verified: true,
            deduplicated: true as const,
            entityRef: orderMeta.orderRef,
            ...safeJsonParse<Record<string, unknown>>(existingSyncFromEvent.response_json, {}),
          };
        }
        return {
          verified: true,
          deduplicated: true as const,
          entityRef: orderMeta.orderRef,
          receiptNumber: String(evMeta.receiptNumber || ''),
        };
      }

      const existingSync = (await tx
        .prepare(`SELECT server_entity_id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
        .get(businessId, canonicalSyncKey)) as { server_entity_id: string; response_json: string } | undefined;
      if (existingSync) {
        if (existingSync.server_entity_id !== orderMeta.folioId) {
          return {
            collisionError: 'Idempotency collision: gateway reference already settled a different folio.',
            status: 409 as const,
          };
        }
        return {
          verified: true,
          deduplicated: true as const,
          entityRef: orderMeta.orderRef,
          ...safeJsonParse<Record<string, unknown>>(existingSync.response_json, {}),
        };
      }

      const currentOrd = (await tx
        .prepare(`SELECT payment_status FROM orders WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(orderId, businessId)) as { payment_status: string } | undefined;
      if (currentOrd && String(currentOrd.payment_status) === 'paid') {
        return {
          verified: true,
          deduplicated: true as const,
          entityRef: orderMeta.orderRef,
        };
      }

      const applied = await applyPaymentToFolio(tx, {
        businessId,
        folioId: orderMeta.folioId,
        payments: [{ method: 'paystack', amount: orderMeta.expectedAmount, providerRef: verification.providerRef }],
        actorUserId: null,
        actorName: 'QR Guest Checkout',
        notes: `Verified QR Paystack payment (${verification.providerRef}) for ${orderMeta.orderRef}`,
        clientTxId: canonicalSyncKey,
      });

      await tx
        .prepare(
          `INSERT INTO payment_webhook_events (id, scope, provider, event_key, business_id, status, payload_json, processed_at)
           VALUES (?, 'business_customer', 'paystack', ?, ?, 'processed', ?, ?)`
        )
        .run(
          newId('whe'),
          settlementEventKey,
          businessId,
          JSON.stringify({
            source: 'public_qr_verify',
            businessId,
            folioId: orderMeta.folioId,
            orderId,
            gatewayRef: submittedRef,
            providerRef: verification.providerRef,
            amount: applied.amountCollected,
            receiptNumber: applied.receiptNumber,
          }),
          nowIso()
        );

      await notifyManagement(tx, businessId, {
        category: 'qr_order_paid',
        title: `QR Order Paid: ${orderMeta.orderRef}`,
        message: `QR guest completed Paystack payment (Receipt ${applied.receiptNumber}).`,
        linkUrl: '/staff',
      });

      await recordAuditLog(tx, {
        businessId,
        branchId: targetRow!.branch_id,
        actorName: 'QR Guest Checkout',
        action: 'qr_paystack_payment_verified',
        entityType: 'order',
        entityId: orderId,
        newValue: { gatewayRef: submittedRef, providerRef: verification.providerRef, receiptNumber: applied.receiptNumber },
      });

      return {
        verified: true,
        entityRef: orderMeta.orderRef,
        receiptNumber: applied.receiptNumber,
        amountCollected: applied.amountCollected,
      };
    });

    if (settled && 'collisionError' in settled && settled.collisionError) {
      return NextResponse.json({ error: settled.collisionError }, { status: settled.status });
    }

    return NextResponse.json(settled);
  } catch (err) {
    return handleApiError(err);
  }
}
