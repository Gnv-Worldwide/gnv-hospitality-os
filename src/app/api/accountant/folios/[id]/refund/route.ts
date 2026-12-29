import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertSameBusinessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { AuthError } from '@/lib/auth/errors';
import { isCentralAccountingAuthority, isManagementRole, PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { refundFolioPayment } from '@/lib/domain/folios';
import {
  isRefundLockStale,
  recoverSingleStaleRefundOperation,
  type RefundSyncRecordPayload,
} from '@/lib/domain/refund-recovery';
import { assertGatewayActiveOrThrow } from '@/lib/payments/gateway-control';
import { reconcileRefundWithProvider, refundPaymentWithProvider } from '@/lib/payments/providers';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { DomainError, generateRef, handleApiError, parseBoundedJson, roundMoney, safeJsonParse } from '@/lib/utils/format';

interface RefundSyncState {
  operationKey: string;
  clientTxId: string | null;
  folioId: string;
  folioChargeId: string | null;
  paymentMethod: 'cash' | 'pos_card' | 'bank_transfer' | 'paystack' | 'flutterwave' | 'online';
  amount: number;
  reason: string;
  origRef: string;
  gatewayRefundRef: string;
  pendingPaymentId: string | null;
  providerStatus?: string;
  processingStartedAt?: string;
  finalResult?: { refundRef: string; balanceDue: number; providerRef: string };
  errorMessage?: string;
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_REFUND_ISSUE);

    const { id } = await context.params;
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const centralAccess = isCentralAccountingAuthority(session) || isManagementRole(session.role);
    const folioChargeId = body.folioChargeId ? String(body.folioChargeId).trim() : null;

    const precheckResult = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);

      const folioPre = (await tx
        .prepare(`SELECT id, business_id, branch_id, folio_type, total_paid FROM customer_folios WHERE id = ?`)
        .get(id)) as { id: string; business_id: string; branch_id: string; folio_type: string; total_paid: number } | undefined;
      if (!folioPre) {
        return { errorResponse: NextResponse.json({ error: 'Folio not found' }, { status: 404 }) };
      }
      await assertSameBusinessOrAlert(session, folioPre.business_id, 'issue folio refund');
      await assertBranchAccessOrAlert(session, String(folioPre.branch_id), 'issue folio refund', {
        allowCentralAccounting: true,
        tx,
      });

      if (folioChargeId) {
        const chg = (await tx
          .prepare(`SELECT id, business_id, branch_id, folio_id, department_id FROM folio_charges WHERE id = ?`)
          .get(folioChargeId)) as
          | { id: string; business_id: string; branch_id: string; folio_id: string; department_id: string }
          | undefined;
        if (!chg) {
          return { errorResponse: NextResponse.json({ error: 'Folio charge not found' }, { status: 404 }) };
        }
        await assertSameBusinessOrAlert(session, String(chg.business_id), 'refund folio charge');
        if (String(chg.folio_id) !== id) {
          return { errorResponse: NextResponse.json({ error: 'Folio charge does not belong to this folio.' }, { status: 400 }) };
        }
        await assertBranchAccessOrAlert(session, String(chg.branch_id), 'refund folio charge', {
          allowCentralAccounting: true,
          tx,
        });
        if (
          !centralAccess &&
          session.role !== 'branch_manager' &&
          session.role !== 'accountant' &&
          session.departmentId
        ) {
          await assertDepartmentAccessOrAlert(session, String(chg.department_id), 'refund folio charge');
        }
      } else if (
        !centralAccess &&
        session.role !== 'branch_manager' &&
        session.role !== 'accountant' &&
        session.departmentId
      ) {
        const deptCharge = (await tx
          .prepare(
            `SELECT id FROM folio_charges
             WHERE folio_id = ? AND business_id = ? AND department_id = ? AND amount_paid > 0
             LIMIT 1`
          )
          .get(id, session.businessId, session.departmentId)) as { id: string } | undefined;
        if (!deptCharge) {
          return {
            errorResponse: NextResponse.json(
              { error: 'Department-scoped staff can only refund folios containing paid charges from their own department.' },
              { status: 403 }
            ),
          };
        }

        // Reject unscoped refunds without a folioChargeId when the folio contains
        // room charges or charges belonging to other/unassigned departments.
        if (folioPre.folio_type === 'room_folio') {
          return {
            errorResponse: NextResponse.json(
              { error: 'Department-scoped staff must specify folioChargeId when refunding a room folio.' },
              { status: 403 }
            ),
          };
        }
        const foreignCharge = (await tx
          .prepare(
            `SELECT id FROM folio_charges
             WHERE folio_id = ? AND business_id = ? AND (department_id IS NULL OR department_id != ?)
             LIMIT 1`
          )
          .get(id, session.businessId, session.departmentId)) as { id: string } | undefined;
        if (foreignCharge) {
          return {
            errorResponse: NextResponse.json(
              { error: 'Specify folioChargeId belonging to your department when refunding a multi-department folio.' },
              { status: 403 }
            ),
          };
        }
      }
      return { folioPre };
    });
    if ('errorResponse' in precheckResult && precheckResult.errorResponse) {
      return precheckResult.errorResponse;
    }
    const folioPre = precheckResult.folioPre;
    void folioPre;

    const { origPay, activeLocks, biz } = await withTenantTransaction(session.businessId, async (tx) => {
      const orig = (await tx
        .prepare(
          `SELECT payment_method, provider_ref
           FROM payments
           WHERE folio_id = ? AND business_id = ? AND payment_type IN ('payment', 'deposit') AND status = 'completed'
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(id, session.businessId)) as { payment_method: string; provider_ref: string } | undefined;

      const locks = (await tx
        .prepare(
          `SELECT id, status, response_json, created_at FROM sync_receipts
           WHERE business_id = ? AND entity_type = 'folio_refund' AND server_entity_id = ? AND status IN ('processing', 'recovering')`
        )
        .all(session.businessId, id)) as Array<{
        id: string;
        status: string;
        response_json: string;
        created_at: string;
      }>;

      const businessRow = (await tx
        .prepare(`SELECT currency FROM businesses WHERE id = ?`)
        .get(session.businessId)) as { currency?: string } | undefined;

      return { origPay: orig, activeLocks: locks, biz: businessRow };
    });

    const method = (body.paymentMethod || origPay?.payment_method || 'cash') as
      | 'cash'
      | 'pos_card'
      | 'bank_transfer'
      | 'paystack'
      | 'flutterwave'
      | 'online';
    if (method === 'flutterwave') {
      const db = await getDb();
      await assertGatewayActiveOrThrow(db, 'flutterwave', {
        channel: 'accountant_folio_refund',
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
    }

    const refundAmount = roundMoney(Number(body.amount || 0));
    const reason = String(body.reason || '');
    const clientTxIdRaw = body.clientTxId ? String(body.clientTxId).trim().slice(0, 80) : null;
    const reconcileOpRaw = body.reconcileOperationId ? String(body.reconcileOperationId).trim().slice(0, 120) : null;
    const operationKey = reconcileOpRaw || (clientTxIdRaw ? `rfd:${id}:${clientTxIdRaw}` : `rfd:${id}:${newId('op')}`);
    const isOnlineMethod = method === 'paystack' || method === 'online';
    const origRef = isOnlineMethod ? String(body.originalReference || origPay?.provider_ref || '').trim() : '';

    if (!reconcileOpRaw && (!Number.isFinite(refundAmount) || refundAmount <= 0 || !reason.trim())) {
      return NextResponse.json({ error: 'Refund amount and reason are required' }, { status: 400 });
    }
    if (isOnlineMethod && !origRef && !reconcileOpRaw) {
      return NextResponse.json(
        { error: 'Original gateway transaction reference is required to refund an online payment.' },
        { status: 400 }
      );
    }

    const db = await getDb();
    const allowSandboxFlags = process.env.NODE_ENV !== 'production';
    const confirmSandbox = allowSandboxFlags && body.confirmSandbox === true;

    // Opportunistically recover any stale (>10m) 'processing'/'recovering' refund locks on this folio before claiming
    for (const lockRow of activeLocks) {
      const lockMeta = safeJsonParse<RefundSyncRecordPayload>(lockRow.response_json, {});
      if (isRefundLockStale(lockRow.status, lockMeta, lockRow.created_at)) {
        await recoverSingleStaleRefundOperation(db, {
          businessId: session.businessId,
          syncId: lockRow.id,
          confirmSandbox,
        });
      }
    }

    // Phase 1: Durable idempotency claim & concurrency lock before external gateway I/O
    const claim = await withTenantTransaction(session.businessId, async (tx) => {
      const folio = (await tx
        .prepare(
          `SELECT * FROM customer_folios WHERE id = ? AND business_id = ?${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`
        )
        .get(id, session.businessId)) as Record<string, unknown> | undefined;
      if (!folio) throw new DomainError('Folio not found', 404);

      const existingSync = (await tx
        .prepare(`SELECT id, server_entity_id, status, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
        .get(session.businessId, operationKey)) as
        | { id: string; server_entity_id: string; status: string; response_json: string }
        | undefined;

      if (existingSync) {
        if (existingSync.server_entity_id !== id) {
          throw new DomainError('Idempotency key belongs to another folio.', 409, 'IDEMPOTENCY_COLLISION');
        }
        const meta = safeJsonParse<Partial<RefundSyncState>>(existingSync.response_json, {});
        if (existingSync.status === 'committed' && meta.finalResult) {
          return {
            kind: 'deduplicated' as const,
            result: meta.finalResult,
            operationKey,
          };
        }
        if (existingSync.status === 'processing') {
          throw new DomainError(
            'A refund operation for this key is currently in progress.',
            409,
            'CONCURRENT_REFUND_IN_PROGRESS'
          );
        }
        if (existingSync.status === 'pending_reconciliation') {
          if (
            refundAmount > 0 &&
            meta.amount !== undefined &&
            Math.abs(roundMoney(meta.amount) - refundAmount) > 0.01
          ) {
            throw new DomainError(
              'Idempotency collision: refund retry amount does not match pending refund.',
              409,
              'IDEMPOTENCY_AMOUNT_MISMATCH'
            );
          }
          // Mark processing during reconciliation so two concurrent retries cannot race either
          const nextReconcileMeta = {
            ...meta,
            processingStartedAt: new Date().toISOString(),
          };
          const lockReconcile = await tx
            .prepare(
              `UPDATE sync_receipts SET status = 'processing', response_json = ?
               WHERE id = ? AND business_id = ? AND status = 'pending_reconciliation'`
            )
            .run(JSON.stringify(nextReconcileMeta), existingSync.id, session.businessId);
          if (lockReconcile.changes !== 1) {
            throw new DomainError(
              'Pending refund is currently being reconciled by another request.',
              409,
              'CONCURRENT_REFUND_IN_PROGRESS'
            );
          }
          return {
            kind: 'reconcile_pending' as const,
            syncId: existingSync.id,
            state: {
              operationKey,
              clientTxId: meta.clientTxId ?? clientTxIdRaw,
              folioId: id,
              folioChargeId: meta.folioChargeId ?? folioChargeId,
              paymentMethod: (meta.paymentMethod || method) as RefundSyncState['paymentMethod'],
              amount: roundMoney(meta.amount ?? refundAmount),
              reason: meta.reason || reason,
              origRef: meta.origRef || origRef,
              gatewayRefundRef: meta.gatewayRefundRef || '',
              pendingPaymentId: meta.pendingPaymentId || null,
            } satisfies RefundSyncState,
          };
        }
      }

      // Folio-level concurrency guard: prevent two simultaneous calls (even without clientTxId) from issuing concurrent refunds
      const activeOther = (await tx
        .prepare(
          `SELECT id FROM sync_receipts
           WHERE business_id = ? AND entity_type = 'folio_refund' AND server_entity_id = ? AND status IN ('processing', 'recovering')
           LIMIT 1`
        )
        .get(session.businessId, id)) as { id: string } | undefined;
      if (activeOther) {
        throw new DomainError(
          'Another refund is currently in progress for this folio. Please wait for it to finish.',
          409,
          'CONCURRENT_REFUND_IN_PROGRESS'
        );
      }

      // Reserve against total_paid minus any pending refunds awaiting provider confirmation
      const pendRow = (await tx
        .prepare(
          `SELECT COALESCE(SUM(ABS(amount)), 0) AS pending_sum
           FROM payments
           WHERE folio_id = ? AND business_id = ? AND payment_type = 'refund' AND status = 'pending'`
        )
        .get(id, session.businessId)) as { pending_sum: number };
      const availableRefundable = roundMoney(Math.max(0, Number(folio.total_paid || 0) - Number(pendRow.pending_sum || 0)));
      if (refundAmount > availableRefundable + 0.01) {
        throw new DomainError(
          Number(pendRow.pending_sum || 0) > 0
            ? 'Refund amount exceeds remaining refundable balance after accounting for pending refunds awaiting provider confirmation.'
            : 'Refund amount cannot exceed total paid on this folio',
          400
        );
      }

      const initialMeta: RefundSyncState = {
        operationKey,
        clientTxId: clientTxIdRaw,
        folioId: id,
        folioChargeId,
        paymentMethod: method,
        amount: refundAmount,
        reason,
        origRef,
        gatewayRefundRef: '',
        pendingPaymentId: null,
        processingStartedAt: new Date().toISOString(),
      };

      // Offline refund methods settle atomically inside this same transaction
      if (!isOnlineMethod) {
        const offlineResult = await refundFolioPayment(tx, {
          businessId: session.businessId,
          folioId: id,
          folioChargeId,
          paymentMethod: method,
          amount: refundAmount,
          reason,
          providerRef: '',
          clientTxId: operationKey,
          actorUserId: session.userId,
          actorName: session.fullName,
        });
        initialMeta.finalResult = offlineResult;

        if (existingSync) {
          await tx
            .prepare(`UPDATE sync_receipts SET status = 'committed', response_json = ? WHERE id = ? AND business_id = ?`)
            .run(JSON.stringify(initialMeta), existingSync.id, session.businessId);
        } else {
          await tx
            .prepare(
              `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, status, response_json)
               VALUES (?, ?, ?, 'folio_refund', ?, 'committed', ?)`
            )
            .run(newId('syn'), session.businessId, operationKey, id, JSON.stringify(initialMeta));
        }
        return { kind: 'completed_offline' as const, result: offlineResult, operationKey };
      }

      let syncId = existingSync?.id || '';
      if (existingSync) {
        await tx
          .prepare(`UPDATE sync_receipts SET status = 'processing', response_json = ? WHERE id = ? AND business_id = ?`)
          .run(JSON.stringify(initialMeta), existingSync.id, session.businessId);
      } else {
        syncId = newId('syn');
        await tx
          .prepare(
            `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, status, response_json)
             VALUES (?, ?, ?, 'folio_refund', ?, 'processing', ?)`
          )
          .run(syncId, session.businessId, operationKey, id, JSON.stringify(initialMeta));
      }

      return { kind: 'execute_online' as const, syncId, state: initialMeta };
    });

    if (claim.kind === 'deduplicated') {
      return NextResponse.json({ ...claim.result, deduplicated: true, operationId: claim.operationKey }, { status: 200 });
    }
    if (claim.kind === 'completed_offline') {
      return NextResponse.json({ ...claim.result, operationId: claim.operationKey }, { status: 201 });
    }

    const opState = claim.state;
    const syncId = claim.syncId;

    // Phase 2A: Reconcile existing pending refund rather than launching a duplicate POST /refund
    if (claim.kind === 'reconcile_pending') {
      const rec = await reconcileRefundWithProvider(db, {
        businessId: session.businessId,
        provider: opState.paymentMethod as 'paystack' | 'online',
        originalReference: opState.origRef,
        refundRef: opState.gatewayRefundRef || undefined,
        amount: opState.amount,
        confirmSandbox,
      });

      if (rec.state === 'confirmed') {
        const finalized = await withTenantTransaction(session.businessId, async (tx) => {
          const r = await refundFolioPayment(tx, {
            businessId: session.businessId,
            folioId: id,
            folioChargeId: opState.folioChargeId,
            paymentMethod: opState.paymentMethod,
            amount: opState.amount,
            reason: opState.reason,
            providerRef: rec.refundRef || opState.gatewayRefundRef,
            clientTxId: opState.operationKey,
            existingPendingPaymentId: opState.pendingPaymentId,
            actorUserId: session.userId,
            actorName: session.fullName,
          });
          const nextMeta: RefundSyncState = {
            ...opState,
            gatewayRefundRef: rec.refundRef || opState.gatewayRefundRef,
            providerStatus: rec.providerStatus,
            finalResult: r,
          };
          await tx
            .prepare(`UPDATE sync_receipts SET status = 'committed', response_json = ? WHERE id = ? AND business_id = ?`)
            .run(JSON.stringify(nextMeta), syncId, session.businessId);
          return r;
        });
        return NextResponse.json(
          { ...finalized, reconciled: true, operationId: opState.operationKey },
          { status: 201 }
        );
      }

      if (rec.state === 'failed') {
        await withTenantTransaction(session.businessId, async (tx) => {
          if (opState.pendingPaymentId) {
            await tx
              .prepare(
                `UPDATE payments SET status = 'failed', reconciliation_status = 'failed'
                 WHERE id = ? AND business_id = ? AND status = 'pending'`
              )
              .run(opState.pendingPaymentId, session.businessId);
          }
          const nextMeta: RefundSyncState = {
            ...opState,
            providerStatus: rec.providerStatus,
            errorMessage: rec.message,
          };
          await tx
            .prepare(`UPDATE sync_receipts SET status = 'failed', response_json = ? WHERE id = ? AND business_id = ?`)
            .run(JSON.stringify(nextMeta), syncId, session.businessId);
          await recordAuditLog(tx, {
            businessId: session.businessId,
            branchId: String(folioPre.branch_id),
            actorUserId: session.userId,
            actorName: session.fullName,
            action: 'folio_refund_provider_failed',
            entityType: 'customer_folio',
            entityId: id,
            newValue: { operationKey: opState.operationKey, amount: opState.amount, reason: rec.message },
          });
        });
        return NextResponse.json(
          { error: rec.message, status: 'failed', operationId: opState.operationKey },
          { status: 502 }
        );
      }

      // Still pending / uncertain -> return to pending_reconciliation without decrementing folio balances
      await withTenantTransaction(session.businessId, async (tx) => {
        const nextMeta: RefundSyncState = {
          ...opState,
          gatewayRefundRef: rec.refundRef || opState.gatewayRefundRef,
          providerStatus: rec.providerStatus,
        };
        await tx
          .prepare(
            `UPDATE sync_receipts SET status = 'pending_reconciliation', response_json = ? WHERE id = ? AND business_id = ?`
          )
          .run(JSON.stringify(nextMeta), syncId, session.businessId);
      });
      return NextResponse.json(
        {
          ok: false,
          pending: true,
          reconciliationRequired: true,
          status: 'pending_reconciliation',
          operationId: opState.operationKey,
          providerRef: rec.refundRef || opState.gatewayRefundRef,
          message: rec.message,
        },
        { status: 202 }
      );
    }

    // Phase 2B: Initiate online provider refund
    let gwRefund: Awaited<ReturnType<typeof refundPaymentWithProvider>>;
    try {
      gwRefund = await refundPaymentWithProvider(db, {
        businessId: session.businessId,
        provider: opState.paymentMethod === 'online' ? 'online' : 'paystack',
        originalReference: opState.origRef,
        amount: opState.amount,
        currency: biz?.currency || 'NGN',
        reason: opState.reason,
        confirmSandbox,
      });
    } catch (gwErr) {
      // Definitive gateway rejection (e.g. 4xx / missing merchant credentials): persist failed state & clear lock without decrementing balances
      await withTenantTransaction(session.businessId, async (tx) => {
        const failMeta: RefundSyncState = {
          ...opState,
          providerStatus: 'failed',
          errorMessage: gwErr instanceof Error ? gwErr.message : 'Gateway refund rejected',
        };
        await tx
          .prepare(`UPDATE sync_receipts SET status = 'failed', response_json = ? WHERE id = ? AND business_id = ?`)
          .run(JSON.stringify(failMeta), syncId, session.businessId);
      }).catch(() => {});
      throw gwErr;
    }

    if (gwRefund.pending || !gwRefund.refunded) {
      const pendingPaymentId = await withTenantTransaction(session.businessId, async (tx) => {
        const existingPending = (await tx
          .prepare(`SELECT id FROM payments WHERE business_id = ? AND client_tx_id = ? LIMIT 1`)
          .get(session.businessId, opState.operationKey)) as { id: string } | undefined;

        const payId = existingPending?.id || newId('pay');
        const pendingRefundRef = generateRef('RFD');
        if (existingPending) {
          await tx
            .prepare(
              `UPDATE payments
               SET status = 'pending', reconciliation_status = 'pending_provider_confirmation',
                   provider_ref = CASE WHEN ? != '' THEN ? ELSE provider_ref END
               WHERE id = ? AND business_id = ?`
            )
            .run(gwRefund.refundRef, gwRefund.refundRef, payId, session.businessId);
        } else {
          await tx
            .prepare(
              `INSERT INTO payments
               (id, payment_ref, business_id, branch_id, folio_id, folio_charge_id, receipt_number,
                payment_method, payment_type, amount, status, reconciliation_status, provider_ref, notes,
                recorded_by_user_id, recorded_by_name, client_tx_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'refund', ?, 'pending', 'pending_provider_confirmation', ?, ?, ?, ?, ?)`
            )
            .run(
              payId,
              pendingRefundRef,
              session.businessId,
              String(folioPre.branch_id),
              id,
              opState.folioChargeId,
              pendingRefundRef,
              method,
              opState.amount,
              gwRefund.refundRef || opState.operationKey,
              opState.reason.trim(),
              session.userId,
              session.fullName,
              opState.operationKey
            );
        }

        const nextMeta: RefundSyncState = {
          ...opState,
          gatewayRefundRef: gwRefund.refundRef || '',
          pendingPaymentId: payId,
          providerStatus: gwRefund.providerStatus || 'pending',
        };
        await tx
          .prepare(
            `UPDATE sync_receipts SET status = 'pending_reconciliation', response_json = ? WHERE id = ? AND business_id = ?`
          )
          .run(JSON.stringify(nextMeta), syncId, session.businessId);

        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: String(folioPre.branch_id),
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'folio_refund_pending_reconciliation',
          entityType: 'customer_folio',
          entityId: id,
          newValue: {
            operationKey: opState.operationKey,
            amount: opState.amount,
            providerStatus: gwRefund.providerStatus,
            providerRef: gwRefund.refundRef || undefined,
          },
        });

        return payId;
      });

      return NextResponse.json(
        {
          ok: false,
          pending: true,
          reconciliationRequired: true,
          status: 'pending_reconciliation',
          operationId: opState.operationKey,
          paymentId: pendingPaymentId,
          providerRef: gwRefund.refundRef || '',
          message: gwRefund.message,
        },
        { status: 202 }
      );
    }

    // Provider confirmed refund processed -> finalize database ledger & commit idempotency receipt
    const result = await withTenantTransaction(session.businessId, async (tx) => {
      const settled = await refundFolioPayment(tx, {
        businessId: session.businessId,
        folioId: id,
        folioChargeId: opState.folioChargeId,
        paymentMethod: method,
        amount: opState.amount,
        reason: opState.reason,
        providerRef: gwRefund.refundRef,
        clientTxId: opState.operationKey,
        actorUserId: session.userId,
        actorName: session.fullName,
      });

      const finalMeta: RefundSyncState = {
        ...opState,
        gatewayRefundRef: gwRefund.refundRef,
        providerStatus: gwRefund.providerStatus || 'processed',
        finalResult: settled,
      };
      await tx
        .prepare(`UPDATE sync_receipts SET status = 'committed', response_json = ? WHERE id = ? AND business_id = ?`)
        .run(JSON.stringify(finalMeta), syncId, session.businessId);

      return settled;
    });

    return NextResponse.json({ ...result, operationId: opState.operationKey }, { status: 201 });
  } catch (err) {
    if (err instanceof AuthError || err instanceof DomainError) {
      return handleApiError(err);
    }
    return handleApiError(err);
  }
}
