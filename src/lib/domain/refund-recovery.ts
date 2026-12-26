import type { DbClient } from '@/lib/db/client';
import { newId, withTenantTransaction } from '@/lib/db/client';
import { recordAuditLog } from './audit';
import { recalculateFolioTotals, refundFolioPayment } from './folios';
import { reconcileRefundWithProvider } from '@/lib/payments/providers';
import { generateRef, roundMoney, safeJsonParse } from '@/lib/utils/format';

export const STALE_REFUND_LOCK_TTL_MS = 10 * 60 * 1000;

export interface RefundSyncRecordPayload {
  operationKey?: string;
  clientTxId?: string | null;
  folioId?: string;
  folioChargeId?: string | null;
  paymentMethod?: 'cash' | 'pos_card' | 'bank_transfer' | 'paystack' | 'online';
  amount?: number;
  reason?: string;
  origRef?: string;
  gatewayRefundRef?: string;
  pendingPaymentId?: string | null;
  providerStatus?: string;
  processingStartedAt?: string;
  recoveryStartedAt?: string;
  recoveryAttemptedAt?: string;
  finalResult?: { refundRef: string; balanceDue: number; providerRef: string };
  errorMessage?: string;
}

export function parseUtcDbTimestampMs(raw: string | null | undefined): number {
  if (!raw) return NaN;
  const s = String(raw).trim();
  if (!s) return NaN;
  // Normalize SQLite datetime('now') format "YYYY-MM-DD HH:MM:SS" cleanly to UTC
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) {
    return Date.parse(s.replace(' ', 'T') + 'Z');
  }
  return Date.parse(s);
}

export function isRefundLockStale(
  status: string,
  meta: RefundSyncRecordPayload,
  createdAt: string | null | undefined,
  nowMs: number = Date.now(),
  staleAfterMs: number = STALE_REFUND_LOCK_TTL_MS
): boolean {
  if (status !== 'processing' && status !== 'recovering') return false;
  const candidateTs =
    status === 'recovering'
      ? meta.recoveryStartedAt || meta.processingStartedAt || createdAt
      : meta.processingStartedAt || createdAt;
  const parsed = parseUtcDbTimestampMs(candidateTs);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed >= staleAfterMs;
}

export type SingleRefundRecoveryOutcome =
  | 'recovered_completed'
  | 'preserved_pending'
  | 'marked_failed'
  | 'skipped_contended'
  | 'not_stale';

/**
 * Atomically claims a single stale ('processing' > 10m) or abandoned ('recovering' > 10m)
 * refund operation, reconciles with the payment provider before ever allowing a new charge/refund,
 * and ensures idempotent, single-decrement ledger completion.
 */
export async function recoverSingleStaleRefundOperation(
  db: DbClient,
  params: {
    businessId: string;
    syncId: string;
    staleAfterMs?: number;
    confirmSandbox?: boolean;
  }
): Promise<SingleRefundRecoveryOutcome> {
  const staleAfterMs = params.staleAfterMs ?? STALE_REFUND_LOCK_TTL_MS;
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);

  // 1. Atomically acquire exclusive 'recovering' lease
  const claim = await withTenantTransaction(params.businessId, async (tx) => {
    const row = (await tx
      .prepare(
        `SELECT id, client_tx_id, server_entity_id, status, response_json, created_at
         FROM sync_receipts
         WHERE id = ? AND business_id = ? AND entity_type = 'folio_refund'${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`
      )
      .get(params.syncId, params.businessId)) as
      | {
          id: string;
          client_tx_id: string;
          server_entity_id: string;
          status: string;
          response_json: string;
          created_at: string;
        }
      | undefined;

    if (!row) return { status: 'skip' as const };
    if (row.status !== 'processing' && row.status !== 'recovering' && row.status !== 'pending_reconciliation') {
      return { status: 'skip' as const };
    }

    const meta = safeJsonParse<RefundSyncRecordPayload>(row.response_json, {});
    if (row.status === 'pending_reconciliation') {
      const refTs = meta.recoveryAttemptedAt || meta.processingStartedAt || row.created_at;
      const parsedTs = parseUtcDbTimestampMs(refTs);
      if (Number.isFinite(parsedTs) && nowMs - parsedTs < staleAfterMs) {
        return { status: 'not_stale' as const };
      }
    } else if (!isRefundLockStale(row.status, meta, row.created_at, nowMs, staleAfterMs)) {
      return { status: row.status === 'recovering' ? ('skip' as const) : ('not_stale' as const) };
    }

    const prevStatus = row.status;
    const nextMeta: RefundSyncRecordPayload = {
      ...meta,
      recoveryStartedAt: nowIso,
      recoveryAttemptedAt: nowIso,
    };

    const upd = await tx
      .prepare(
        `UPDATE sync_receipts
         SET status = 'recovering', response_json = ?
         WHERE id = ? AND business_id = ? AND status = ?`
      )
      .run(JSON.stringify(nextMeta), row.id, params.businessId, prevStatus);

    if (upd.changes !== 1) {
      return { status: 'skip' as const };
    }

    const folio = (await tx
      .prepare(`SELECT branch_id FROM customer_folios WHERE id = ? AND business_id = ?`)
      .get(row.server_entity_id, params.businessId)) as { branch_id: string } | undefined;

    // Check if the database payment ledger already completed before the previous worker crashed
    const existingPay = (await tx
      .prepare(
        `SELECT id, payment_ref, provider_ref, status
         FROM payments
         WHERE business_id = ? AND client_tx_id = ? AND payment_type = 'refund'
         LIMIT 1`
      )
      .get(params.businessId, row.client_tx_id)) as
      | { id: string; payment_ref: string; provider_ref: string; status: string }
      | undefined;

    if (existingPay && existingPay.status === 'completed') {
      const updated = await recalculateFolioTotals(tx, row.server_entity_id);
      const finalResult = {
        refundRef: existingPay.payment_ref,
        balanceDue: updated.balanceDue,
        providerRef: existingPay.provider_ref || meta.gatewayRefundRef || '',
      };
      await tx
        .prepare(`UPDATE sync_receipts SET status = 'committed', response_json = ? WHERE id = ? AND business_id = ?`)
        .run(JSON.stringify({ ...nextMeta, providerStatus: 'processed', finalResult }), row.id, params.businessId);

      await recordAuditLog(tx, {
        businessId: params.businessId,
        branchId: folio?.branch_id || null,
        actorUserId: null,
        actorName: 'Refund Recovery Worker',
        action: 'folio_refund_recovery_already_completed',
        entityType: 'customer_folio',
        entityId: row.server_entity_id,
        newValue: {
          operationKey: row.client_tx_id,
          refundRef: existingPay.payment_ref,
        },
      });

      return { status: 'already_completed' as const };
    }

    return {
      status: 'claimed' as const,
      row,
      branchId: folio?.branch_id || null,
      existingPendingId: existingPay?.status === 'pending' ? existingPay.id : meta.pendingPaymentId || null,
      meta: nextMeta,
    };
  });

  if (claim.status === 'not_stale') return 'not_stale';
  if (claim.status === 'skip') return 'skipped_contended';
  if (claim.status === 'already_completed') return 'recovered_completed';
  if (claim.status !== 'claimed' || !claim.row || !claim.meta) return 'skipped_contended';

  const { row, branchId, existingPendingId, meta } = claim;
  const folioId = meta.folioId || row.server_entity_id;
  const method = meta.paymentMethod || 'paystack';
  const amount = roundMoney(Number(meta.amount || 0));
  const reason = String(meta.reason || 'Recovered refund operation');
  const origRef = String(meta.origRef || '').trim();
  const isOnline = method === 'paystack' || method === 'online';

  if (!isOnline || !origRef || amount <= 0) {
    // Non-online or incomplete pre-gateway crash without an external reference: move safely to unresolved/failed
    await withTenantTransaction(params.businessId, async (tx) => {
      await tx
        .prepare(`UPDATE sync_receipts SET status = 'failed', response_json = ? WHERE id = ? AND business_id = ?`)
        .run(JSON.stringify({ ...meta, errorMessage: 'Stale incomplete operation cleared safely.' }), row.id, params.businessId);
      await recordAuditLog(tx, {
        businessId: params.businessId,
        branchId,
        actorUserId: null,
        actorName: 'Refund Recovery Worker',
        action: 'folio_refund_recovery_cleared_incomplete',
        entityType: 'customer_folio',
        entityId: folioId,
        newValue: { operationKey: row.client_tx_id, method, amount },
      });
    });
    return 'marked_failed';
  }

  // 2. Query Paystack before permitting any new external call
  const rec = await reconcileRefundWithProvider(db, {
    businessId: params.businessId,
    provider: method === 'online' ? 'online' : 'paystack',
    originalReference: origRef,
    refundRef: meta.gatewayRefundRef || undefined,
    amount,
    confirmSandbox: Boolean(params.confirmSandbox),
  });

  // 3. Apply authoritative outcome idempotently inside withTenantTransaction
  if (rec.state === 'confirmed') {
    const confirmedOutcome = await withTenantTransaction(params.businessId, async (tx) => {
      const lockedPay = (await tx
        .prepare(
          `SELECT id, payment_ref, provider_ref, status
           FROM payments
           WHERE business_id = ? AND client_tx_id = ? AND payment_type = 'refund'
           LIMIT 1`
        )
        .get(params.businessId, row.client_tx_id)) as
        | { id: string; payment_ref: string; provider_ref: string; status: string }
        | undefined;

      if (lockedPay && lockedPay.status === 'completed') {
        const updated = await recalculateFolioTotals(tx, folioId);
        const finalResult = {
          refundRef: lockedPay.payment_ref,
          balanceDue: updated.balanceDue,
          providerRef: lockedPay.provider_ref || rec.refundRef || '',
        };
        await tx
          .prepare(`UPDATE sync_receipts SET status = 'committed', response_json = ? WHERE id = ? AND business_id = ?`)
          .run(JSON.stringify({ ...meta, providerStatus: rec.providerStatus, finalResult }), row.id, params.businessId);
        return 'recovered_completed' as const;
      }

      const settled = await refundFolioPayment(tx, {
        businessId: params.businessId,
        folioId,
        folioChargeId: meta.folioChargeId ?? null,
        paymentMethod: method,
        amount,
        reason,
        providerRef: rec.refundRef || meta.gatewayRefundRef || '',
        clientTxId: row.client_tx_id,
        existingPendingPaymentId: lockedPay?.status === 'pending' ? lockedPay.id : existingPendingId,
        actorUserId: null,
        actorName: 'Refund Recovery Worker',
      });

      await tx
        .prepare(`UPDATE sync_receipts SET status = 'committed', response_json = ? WHERE id = ? AND business_id = ?`)
        .run(
          JSON.stringify({
            ...meta,
            gatewayRefundRef: rec.refundRef || meta.gatewayRefundRef || '',
            providerStatus: rec.providerStatus,
            finalResult: settled,
          }),
          row.id,
          params.businessId
        );

      await recordAuditLog(tx, {
        businessId: params.businessId,
        branchId,
        actorUserId: null,
        actorName: 'Refund Recovery Worker',
        action: 'folio_refund_recovery_confirmed',
        entityType: 'customer_folio',
        entityId: folioId,
        newValue: {
          operationKey: row.client_tx_id,
          refundRef: settled.refundRef,
          providerRef: rec.refundRef || meta.gatewayRefundRef || undefined,
          amount,
        },
      });

      return 'recovered_completed' as const;
    });
    return confirmedOutcome;
  }

  if (rec.state === 'failed') {
    await withTenantTransaction(params.businessId, async (tx) => {
      if (existingPendingId) {
        await tx
          .prepare(
            `UPDATE payments SET status = 'failed', reconciliation_status = 'failed'
             WHERE id = ? AND business_id = ? AND status = 'pending'`
          )
          .run(existingPendingId, params.businessId);
      }
      await tx
        .prepare(`UPDATE sync_receipts SET status = 'failed', response_json = ? WHERE id = ? AND business_id = ?`)
        .run(
          JSON.stringify({ ...meta, providerStatus: rec.providerStatus, errorMessage: rec.message }),
          row.id,
          params.businessId
        );
      await recordAuditLog(tx, {
        businessId: params.businessId,
        branchId,
        actorUserId: null,
        actorName: 'Refund Recovery Worker',
        action: 'folio_refund_recovery_provider_failed',
        entityType: 'customer_folio',
        entityId: folioId,
        newValue: { operationKey: row.client_tx_id, amount, providerStatus: rec.providerStatus },
      });
    });
    return 'marked_failed';
  }

  // Provider reports 'pending' or status could not be established ('uncertain') -> preserve safe unresolved state
  await withTenantTransaction(params.businessId, async (tx) => {
    const existingPay = (await tx
      .prepare(
        `SELECT id, status FROM payments
         WHERE business_id = ? AND client_tx_id = ? AND payment_type = 'refund'
         LIMIT 1`
      )
      .get(params.businessId, row.client_tx_id)) as { id: string; status: string } | undefined;

    let payId = existingPay?.id || existingPendingId || null;
    if (!existingPay && branchId) {
      payId = newId('pay');
      const rfdRef = generateRef('RFD');
      await tx
        .prepare(
          `INSERT INTO payments
           (id, payment_ref, business_id, branch_id, folio_id, folio_charge_id, receipt_number,
            payment_method, payment_type, amount, status, reconciliation_status, provider_ref, notes,
            recorded_by_user_id, recorded_by_name, client_tx_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'refund', ?, 'pending', 'pending_provider_confirmation', ?, ?, NULL, 'Refund Recovery Worker', ?)`
        )
        .run(
          payId,
          rfdRef,
          params.businessId,
          branchId,
          folioId,
          meta.folioChargeId ?? null,
          rfdRef,
          method,
          amount,
          rec.refundRef || meta.gatewayRefundRef || row.client_tx_id,
          reason,
          row.client_tx_id
        );
    }

    await tx
      .prepare(
        `UPDATE sync_receipts SET status = 'pending_reconciliation', response_json = ? WHERE id = ? AND business_id = ?`
      )
      .run(
        JSON.stringify({
          ...meta,
          gatewayRefundRef: rec.refundRef || meta.gatewayRefundRef || '',
          pendingPaymentId: payId,
          providerStatus: rec.providerStatus,
        }),
        row.id,
        params.businessId
      );

    await recordAuditLog(tx, {
      businessId: params.businessId,
      branchId,
      actorUserId: null,
      actorName: 'Refund Recovery Worker',
      action:
        rec.state === 'pending'
          ? 'folio_refund_recovery_preserved_pending'
          : 'folio_refund_recovery_preserved_unresolved',
      entityType: 'customer_folio',
      entityId: folioId,
      newValue: {
        operationKey: row.client_tx_id,
        providerState: rec.state,
        providerStatus: rec.providerStatus,
        amount,
      },
    });
  });

  return 'preserved_pending';
}

let globalRecoverySweepActive = false;

/**
 * Scheduled/on-demand recovery sweep for refund operations stuck in 'processing' or 'recovering'
 * beyond STALE_REFUND_LOCK_TTL_MS (10 minutes), and optionally unresolved 'pending_reconciliation' entries.
 * Enforces bounded batch size, execution deadline, and overlap prevention.
 */
export async function recoverStaleRefundOperations(
  db: DbClient,
  options?: {
    businessId?: string;
    staleAfterMs?: number;
    pendingAfterMs?: number;
    includePendingReconciliation?: boolean;
    limit?: number;
    maxExecutionMs?: number;
    confirmSandbox?: boolean;
  }
): Promise<{
  scanned: number;
  recoveredCompleted: number;
  preservedPending: number;
  markedFailed: number;
  skippedContended: number;
  timedOutBudget: boolean;
  overlapSkipped: boolean;
}> {
  const emptySummary = {
    scanned: 0,
    recoveredCompleted: 0,
    preservedPending: 0,
    markedFailed: 0,
    skippedContended: 0,
    timedOutBudget: false,
    overlapSkipped: false,
  };

  if (globalRecoverySweepActive) {
    return { ...emptySummary, overlapSkipped: true };
  }
  globalRecoverySweepActive = true;

  try {
    const staleAfterMs = options?.staleAfterMs ?? STALE_REFUND_LOCK_TTL_MS;
    const pendingAfterMs = options?.pendingAfterMs ?? 2 * 60 * 1000;
    const limit = Math.max(1, Math.min(100, Number(options?.limit || 25)));
    const maxExecutionMs = Math.max(1000, Math.min(50_000, Number(options?.maxExecutionMs || 25_000)));
    const startedAtMs = Date.now();
    const statusesSql = options?.includePendingReconciliation
      ? `('processing', 'recovering', 'pending_reconciliation')`
      : `('processing', 'recovering')`;

    const { withPlatformReadOrWrite } = await import('@/lib/auth/pg-auth-rpc');
    const fetchCandidates = (exec: DbClient) =>
      options?.businessId
        ? exec
            .prepare(
              `SELECT id, business_id, status, response_json, created_at
               FROM sync_receipts
               WHERE business_id = ? AND entity_type = 'folio_refund' AND status IN ${statusesSql}
               ORDER BY created_at ASC
               LIMIT ?`
            )
            .all(options.businessId, limit * 2)
        : exec
            .prepare(
              `SELECT id, business_id, status, response_json, created_at
               FROM sync_receipts
               WHERE entity_type = 'folio_refund' AND status IN ${statusesSql}
               ORDER BY created_at ASC
               LIMIT ?`
            )
            .all(limit * 2);

    const candidates = (await (options?.businessId
      ? withTenantTransaction(options.businessId, fetchCandidates)
      : withPlatformReadOrWrite(db, 'gnv_refund_recovery_cron', fetchCandidates))) as Array<{
      id: string;
      business_id: string;
      status: string;
      response_json: string;
      created_at: string;
    }>;

    const summary = { ...emptySummary };
    const nowMs = Date.now();

    for (const row of candidates) {
      if (summary.scanned >= limit) break;
      if (Date.now() - startedAtMs >= maxExecutionMs) {
        summary.timedOutBudget = true;
        break;
      }

      const meta = safeJsonParse<RefundSyncRecordPayload>(row.response_json, {});
      const rowThreshold = row.status === 'pending_reconciliation' ? pendingAfterMs : staleAfterMs;
      if (row.status === 'pending_reconciliation') {
        const ts = parseUtcDbTimestampMs(meta.recoveryAttemptedAt || meta.processingStartedAt || row.created_at);
        if (!Number.isFinite(ts) || nowMs - ts < rowThreshold) {
          continue;
        }
      } else if (!isRefundLockStale(row.status, meta, row.created_at, nowMs, rowThreshold)) {
        continue;
      }

      summary.scanned += 1;
      const outcome = await recoverSingleStaleRefundOperation(db, {
        businessId: String(row.business_id),
        syncId: String(row.id),
        staleAfterMs: rowThreshold,
        confirmSandbox: options?.confirmSandbox,
      });
      if (outcome === 'recovered_completed') summary.recoveredCompleted += 1;
      else if (outcome === 'preserved_pending') summary.preservedPending += 1;
      else if (outcome === 'marked_failed') summary.markedFailed += 1;
      else if (outcome === 'skipped_contended') summary.skippedContended += 1;
    }

    return summary;
  } finally {
    globalRecoverySweepActive = false;
  }
}
