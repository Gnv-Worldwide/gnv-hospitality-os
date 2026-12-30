import { NextRequest, NextResponse } from 'next/server';
import { newId, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
  buildSqlBranchFilter,
  requireManagementSession,
  requirePermission,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { managerUpdateMaintenanceRequest } from '@/lib/domain/maintenance';
import { SAAS_FEATURES } from '@/lib/saas/plans';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson, roundMoney } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const expenses = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view expenses', { tx });
      const fE = buildSqlBranchFilter('e.branch_id', scope);

      return tx
        .prepare(
          `SELECT e.*, b.name AS branch_name, d.name AS department_name, u.full_name AS recorded_by_name
           FROM expenses e
           JOIN branches b ON b.id = e.branch_id
           LEFT JOIN departments d ON d.id = e.department_id
           LEFT JOIN users u ON u.id = e.recorded_by_user_id
           WHERE e.business_id = ? ${fE.clause}
           ORDER BY e.expense_date DESC, e.created_at DESC LIMIT 100`
        )
        .all(session.businessId, ...fE.args);
    });

    return NextResponse.json({ expenses });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.EXPENSES_RECORD);

    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const amount = roundMoney(Number(body.amount || 0));
    const description = String(body.description || '').trim();
    const category = String(body.category || 'Operations').trim();
    if (amount <= 0 || !description) {
      return NextResponse.json({ error: 'Valid expense amount and description required' }, { status: 400 });
    }

    const branchId = String(body.branchId || session.branchId || '');
    const maintenanceRequestId = body.maintenanceRequestId ? String(body.maintenanceRequestId).trim() : '';
    const isMaintenanceExpense =
      Boolean(maintenanceRequestId) || category.toLowerCase().includes('maintenance') || category.toLowerCase().includes('repair');

    if (isMaintenanceExpense && !maintenanceRequestId) {
      return NextResponse.json(
        {
          error:
            'Maintenance expenditure requires a CEO-approved Maintenance Request. Submit a Maintenance Request for CEO approval first.',
          code: 'MAINTENANCE_CEO_APPROVAL_REQUIRED',
        },
        { status: 403 }
      );
    }

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId, {
        feature: SAAS_FEATURES.EXPENSE_MANAGEMENT,
      });
      assertNotCeoOperationalWrite(session, 'submit operational expenses (use Expense Approvals to approve/reject requests)');
      await assertBranchAccessOrAlert(session, branchId, 'record expense', { tx });
      await assertBranchOperational(tx, session.businessId, branchId, 'expense recording', {
        allowTemporarilyClosed: true,
      });

      if (isMaintenanceExpense) {
        const mntRow = (await tx
          .prepare(`SELECT id, branch_id FROM maintenance_requests WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(maintenanceRequestId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!mntRow) {
          return { status: 404 as const, body: { error: 'Linked maintenance request not found.' } };
        }
        if (String(mntRow.branch_id) !== branchId) {
          await assertBranchAccessOrAlert(session, mntRow.branch_id, 'record maintenance expense across branch', { tx });
          return { status: 403 as const, body: { error: 'Maintenance request belongs to another branch.' } };
        }
        const mntExpResult = await managerUpdateMaintenanceRequest(tx, {
          businessId: session.businessId,
          requestId: maintenanceRequestId,
          action: 'record_expense',
          actorUserId: session.userId,
          actorName: session.fullName || session.role || 'Manager',
          actorRole: session.role || 'manager',
          expenseAmount: amount,
          expenseDescription: description,
          expensePaymentMethod: String(body.paymentMethod || 'cash'),
          expenseInvoiceRef: String(body.receiptUrl || body.invoiceRef || ''),
          expenseDate: String(body.expenseDate || new Date().toISOString().slice(0, 10)),
          rawBody: body,
        });
        return {
          status: 201 as const,
          body: {
            id: mntExpResult.expenseId,
            amount,
            status: 'approved',
            maintenanceExpenseId: mntExpResult.maintenanceExpenseId,
          },
        };
      }

      const id = newId('exp');
      const requireApproval = Boolean(body.requireApproval);
      const status = requireApproval ? 'pending_approval' : 'approved';
      const isRecurring = body.isRecurring ? 1 : 0;

      await tx
        .prepare(
          `INSERT INTO expenses (
             id, business_id, branch_id, department_id, category, description, amount, payment_method,
             expense_date, recorded_by_user_id, approved_by_user_id, receipt_url, status, is_recurring,
             recurrence_interval, next_due_date
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          session.businessId,
          branchId,
          body.departmentId || null,
          category,
          description,
          amount,
          String(body.paymentMethod || 'cash'),
          String(body.expenseDate || new Date().toISOString().slice(0, 10)),
          session.userId,
          requireApproval ? null : session.userId,
          String(body.receiptUrl || ''),
          status,
          isRecurring,
          String(body.recurrenceInterval || ''),
          String(body.nextDueDate || '')
        );

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId,
        departmentId: body.departmentId || null,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'expense_recorded',
        entityType: 'expense',
        entityId: id,
        newValue: { category, description, amount, status, isRecurring },
      });

      return { status: 201 as const, body: { id, amount, status } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.EXPENSES_RECORD);
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const id = String(body.id || '');
    const decision = String(body.decision || '') as 'approved' | 'rejected';
    if (!id || !['approved', 'rejected'].includes(decision)) {
      return NextResponse.json({ error: 'Valid expense id and decision (approved/rejected) required' }, { status: 400 });
    }

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      const existing = (await tx
        .prepare(`SELECT id, branch_id, status FROM expenses WHERE id = ? AND business_id = ?`)
        .get(id, session.businessId)) as { id: string; branch_id: string; status: string } | undefined;
      if (!existing) {
        return { status: 404 as const, body: { error: 'Expense not found' } };
      }
      await assertBranchAccessOrAlert(session, existing.branch_id, 'approve or reject expense', { tx });

      await tx
        .prepare(
          `UPDATE expenses
           SET status = ?, approved_by_user_id = ?, rejection_reason = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(decision, session.userId, String(body.reason || ''), id, session.businessId);

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: existing.branch_id,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: `expense_${decision}`,
        entityType: 'expense',
        entityId: id,
        previousValue: { status: existing.status },
        newValue: { status: decision, reason: String(body.reason || '') },
      });

      return { status: 200 as const, body: { ok: true, id, status: decision } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
