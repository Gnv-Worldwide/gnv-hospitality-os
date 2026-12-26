import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withPlatformAdminTransaction, withTransaction } from '@/lib/db/client';
import {
  assertBusinessInSpecialistScope,
  getSpecialistScopedBusinessIds,
  PLATFORM_PERMISSIONS,
  requirePlatformPermission,
} from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import {
  createOrExecuteSubscriptionRefund,
  decideSubscriptionRefundRequest,
  exportGnvFinanceReport,
  getGnvFinancialIntelligence,
  reconcileSubscriptionRefundRequest,
  resolveReconciliationDiscrepancy,
  runGnvPaymentReconciliation,
} from '@/lib/domain/gnv-finance';
import { generateRef, handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { searchParams } = new URL(req.url);
    const format = searchParams.get('format');
    const filters = {
      currency: searchParams.get('currency') || undefined,
      fromDate: searchParams.get('fromDate') || undefined,
      toDate: searchParams.get('toDate') || undefined,
      planCode: searchParams.get('planCode') || undefined,
      category: searchParams.get('category') || undefined,
      provider: searchParams.get('provider') || undefined,
      granularity: (searchParams.get('granularity') || 'monthly') as 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'annual',
    };

    const load = async (exec: typeof db) => {
      const { authority } = await requirePlatformPermission(
        rawSession,
        [PLATFORM_PERMISSIONS.BILLING_VIEW, PLATFORM_PERMISSIONS.FINANCE_RECONCILE],
        { db: exec }
      );
      const includeInternalNotes =
        authority.isRootAdmin ||
        authority.permissionsSet.has(PLATFORM_PERMISSIONS.FINANCE_RECONCILE) ||
        authority.permissionsSet.has(PLATFORM_PERMISSIONS.BILLING_MANAGE);
      const scopedFilters = {
        ...filters,
        allowedBusinessIds: getSpecialistScopedBusinessIds(authority),
        includeInternalNotes,
      };
      if (format === 'csv' || format === 'xlsx' || format === 'pdf') {
        return exportGnvFinanceReport(exec, format, scopedFilters);
      }
      return getGnvFinancialIntelligence(exec, scopedFilters);
    };

    const res =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(rawSession.userId, load) : await load(db);

    if (format === 'csv' || format === 'xlsx' || format === 'pdf') {
      const exported = res as { body: Uint8Array | string; mimeType: string; filename: string };
      return new NextResponse(typeof exported.body === 'string' ? exported.body : new Uint8Array(exported.body), {
        status: 200,
        headers: {
          'Content-Type': exported.mimeType,
          'Content-Disposition': `attachment; filename="${exported.filename}"`,
          'Cache-Control': 'no-store, private',
        },
      });
    }

    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const body = await parseBoundedJson<Record<string, unknown>>(req, 32 * 1024);
    const action = String(body.action || '').trim();

    const run = async (exec: typeof db) => {
      if (action === 'run_reconciliation') {
        const { session: admin, authority } = await requirePlatformPermission(
          rawSession,
          [PLATFORM_PERMISSIONS.FINANCE_RECONCILE, PLATFORM_PERMISSIONS.BILLING_MANAGE],
          { db: exec }
        );
        return runGnvPaymentReconciliation(exec, {
          actorUserId: admin.userId,
          actorName: admin.fullName,
          allowedBusinessIds: getSpecialistScopedBusinessIds(authority),
        });
      }

      if (action === 'resolve_discrepancy') {
        const { session: admin, authority } = await requirePlatformPermission(
          rawSession,
          [PLATFORM_PERMISSIONS.FINANCE_RECONCILE, PLATFORM_PERMISSIONS.BILLING_MANAGE],
          { db: exec }
        );
        const recRow = (await exec
          .prepare(`SELECT business_id FROM gnv_reconciliation_records WHERE id = ? LIMIT 1`)
          .get(String(body.reconciliationId || ''))) as { business_id: string | null } | undefined;
        if (recRow?.business_id) {
          assertBusinessInSpecialistScope(authority, recRow.business_id, 'resolve reconciliation discrepancies for this business');
        }
        return resolveReconciliationDiscrepancy(exec, {
          reconciliationId: String(body.reconciliationId || ''),
          decision: body.decision === 'ignored' ? 'ignored' : 'resolved',
          notes: String(body.notes || ''),
          createAdjustmentEntry: Boolean(body.createAdjustmentEntry),
          actorUserId: admin.userId,
          actorName: admin.fullName,
        });
      }

      if (action === 'request_refund') {
        const { session: admin, authority } = await requirePlatformPermission(
          rawSession,
          [PLATFORM_PERMISSIONS.FINANCE_RECONCILE, PLATFORM_PERMISSIONS.BILLING_MANAGE],
          { db: exec }
        );
        const payRow = (await exec
          .prepare(`SELECT business_id FROM subscription_payments WHERE id = ? LIMIT 1`)
          .get(String(body.paymentId || ''))) as { business_id: string } | undefined;
        if (payRow) {
          assertBusinessInSpecialistScope(authority, payRow.business_id, 'request refunds for this business');
        }
        return createOrExecuteSubscriptionRefund(exec, {
          paymentId: String(body.paymentId || ''),
          refundAmount: body.refundAmount !== undefined ? Number(body.refundAmount) : undefined,
          reason: String(body.reason || ''),
          revokeLicence: body.revokeLicence !== false,
          executeImmediately: false,
          executionMode:
            body.executionMode === 'manual_adjustment'
              ? 'manual_adjustment'
              : body.executionMode === 'gateway'
              ? 'gateway'
              : undefined,
          actorUserId: admin.userId,
          actorName: admin.fullName,
        });
      }

      if (action === 'decide_refund') {
        const { session: admin, authority } = await requirePlatformPermission(
          rawSession,
          PLATFORM_PERMISSIONS.BILLING_MANAGE,
          { db: exec }
        );
        const reqRow = (await exec
          .prepare(`SELECT business_id FROM subscription_refund_requests WHERE id = ? LIMIT 1`)
          .get(String(body.requestId || ''))) as { business_id: string } | undefined;
        if (reqRow) {
          assertBusinessInSpecialistScope(authority, reqRow.business_id, 'decide refunds for this business');
        }
        return decideSubscriptionRefundRequest(exec, {
          requestId: String(body.requestId || ''),
          decision: body.decision === 'reject' ? 'reject' : 'approve',
          reason: body.reason ? String(body.reason) : undefined,
          executionMode:
            body.executionMode === 'manual_adjustment'
              ? 'manual_adjustment'
              : body.executionMode === 'gateway'
              ? 'gateway'
              : undefined,
          confirmSandbox: process.env.NODE_ENV !== 'production' && body.confirmSandbox === true,
          actorUserId: admin.userId,
          actorName: admin.fullName,
        });
      }

      if (action === 'reconcile_refund') {
        const { session: admin, authority } = await requirePlatformPermission(
          rawSession,
          [PLATFORM_PERMISSIONS.BILLING_MANAGE, PLATFORM_PERMISSIONS.FINANCE_RECONCILE],
          { db: exec }
        );
        const reqRow = (await exec
          .prepare(`SELECT business_id FROM subscription_refund_requests WHERE id = ? LIMIT 1`)
          .get(String(body.requestId || ''))) as { business_id: string } | undefined;
        if (reqRow) {
          assertBusinessInSpecialistScope(authority, reqRow.business_id, 'reconcile refunds for this business');
        }
        return reconcileSubscriptionRefundRequest(exec, {
          requestId: String(body.requestId || ''),
          confirmSandbox: process.env.NODE_ENV !== 'production' && body.confirmSandbox === true,
          actorUserId: admin.userId,
          actorName: admin.fullName,
        });
      }

      if (action === 'manual_adjustment') {
        const { session: admin } = await requirePlatformPermission(
          rawSession,
          PLATFORM_PERMISSIONS.BILLING_MANAGE,
          { db: exec, targetBusinessId: body.businessId ? String(body.businessId) : undefined }
        );
        const businessId = String(body.businessId || '').trim();
        const amount = Number(body.amount);
        const currency = String(body.currency || 'NGN').trim().toUpperCase();
        const notes = String(body.notes || '').trim();
        if (!businessId || !Number.isFinite(amount) || amount === 0 || notes.length < 8) {
          return {
            errorStatus: 400,
            error: 'businessId, non-zero amount, and clear accounting justification (min 8 chars) are required.',
          };
        }
        const id = newId('psl');
        const ref = generateRef('GNV-ADJ');
        const now = nowIso();
        await exec
          .prepare(
            `INSERT INTO platform_subscription_ledger
             (id, invoice_ref, business_id, plan_name, billing_period, entry_type, amount, currency, status, provider, payment_ref, reconciliation_status, reconciled_at, reconciled_by_user_id, notes, created_at)
             VALUES (?, ?, ?, 'Manual Financial Adjustment', 'annual', 'adjustment', ?, ?, 'paid', 'manual_comp', ?, 'manual_reconciled', ?, ?, ?, ?)`
          )
          .run(id, ref, businessId, amount, currency, ref, now, admin.userId, notes, now);

        await recordAuditLog(exec, {
          businessId,
          actorUserId: admin.userId,
          actorName: admin.fullName,
          action: 'gnv_manual_financial_adjustment',
          entityType: 'platform_subscription_ledger',
          entityId: id,
          newValue: { ref, amount, currency, notes },
        });
        return { ok: true, id, invoiceRef: ref };
      }

      return { errorStatus: 400, error: 'Unknown finance action.' };
    };

    const result =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(rawSession.userId, run)
        : await withTransaction((tx) => run(tx));
    if (result && typeof result === 'object' && 'errorStatus' in result) {
      return NextResponse.json({ error: (result as { error: string }).error }, { status: Number((result as { errorStatus: number }).errorStatus) });
    }
    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
