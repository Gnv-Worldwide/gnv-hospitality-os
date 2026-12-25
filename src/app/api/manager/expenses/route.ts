import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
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
import { handleApiError, roundMoney } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const db = await getDb();
    const scope = await resolveScopedBranchFilter(session, branchId, 'view expenses', { tx: db });
    const fE = buildSqlBranchFilter('e.branch_id', scope);

    const expenses = await db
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

    const body = await req.json();
    const amount = roundMoney(Number(body.amount || 0));
    const description = String(body.description || '').trim();
    const category = String(body.category || 'Operations').trim();
    await assertSubscriptionAccess(await getDb(), session.businessId, {
      feature: SAAS_FEATURES.EXPENSE_MANAGEMENT,
    });
    if (amount <= 0 || !description) {
      return NextResponse.json({ error: 'Valid expense amount and description required' }, { status: 400 });
    }

    const branchId = String(body.branchId || session.branchId || '');
    const db = await getDb();
    await assertBranchAccessOrAlert(session, branchId, 'record expense', { tx: db });
    await assertBranchOperational(db, session.businessId, branchId, 'expense recording', {
      allowTemporarilyClosed: true,
    });

    const maintenanceRequestId = body.maintenanceRequestId ? String(body.maintenanceRequestId).trim() : '';
    const isMaintenanceExpense =
      Boolean(maintenanceRequestId) || category.toLowerCase().includes('maintenance') || category.toLowerCase().includes('repair');

    if (isMaintenanceExpense) {
      if (!maintenanceRequestId) {
        return NextResponse.json(
          {
            error:
              'Maintenance expenditure requires a CEO-approved Maintenance Request. Submit a Maintenance Request for CEO approval first.',
            code: 'MAINTENANCE_CEO_APPROVAL_REQUIRED',
          },
          { status: 403 }
        );
      }
      const mntOutcome = await withTenantTransaction(session.businessId, async (tx) => {
        const mntRow = (await tx
          .prepare(`SELECT id, branch_id FROM maintenance_requests WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(maintenanceRequestId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!mntRow) {
          return { missing: true as const };
        }
        if (String(mntRow.branch_id) !== branchId) {
          await assertBranchAccessOrAlert(session, mntRow.branch_id, 'record maintenance expense across branch', { tx });
          return { wrongBranch: true as const };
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
        return { mntExpResult };
      });
      if ('missing' in mntOutcome && mntOutcome.missing) {
        return NextResponse.json({ error: 'Linked maintenance request not found.' }, { status: 404 });
      }
      if ('wrongBranch' in mntOutcome && mntOutcome.wrongBranch) {
        return NextResponse.json({ error: 'Maintenance request belongs to another branch.' }, { status: 403 });
      }
      return NextResponse.json(
        {
          id: mntOutcome.mntExpResult!.expenseId,
          amount,
          status: 'approved',
          maintenanceExpenseId: mntOutcome.mntExpResult!.maintenanceExpenseId,
        },
        { status: 201 }
      );
    }

    const id = newId('exp');
    const requireApproval = Boolean(body.requireApproval);
    const status = requireApproval ? 'pending_approval' : 'approved';
    const isRecurring = body.isRecurring ? 1 : 0;

    await db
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

    await recordAuditLog(db, {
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

    return NextResponse.json({ id, amount, status }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.EXPENSES_RECORD);
    const body = await req.json();
    const id = String(body.id || '');
    const decision = String(body.decision || '') as 'approved' | 'rejected';
    if (!id || !['approved', 'rejected'].includes(decision)) {
      return NextResponse.json({ error: 'Valid expense id and decision (approved/rejected) required' }, { status: 400 });
    }
    const db = await getDb();
    const existing = await db
      .prepare(`SELECT id, branch_id, status FROM expenses WHERE id = ? AND business_id = ?`)
      .get(id, session.businessId) as { id: string; branch_id: string; status: string } | undefined;
    if (!existing) {
      return NextResponse.json({ error: 'Expense not found' }, { status: 404 });
    }
    await assertBranchAccessOrAlert(session, existing.branch_id, 'approve or reject expense', { tx: db });

    await db
      .prepare(
        `UPDATE expenses
         SET status = ?, approved_by_user_id = ?, rejection_reason = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(decision, session.userId, String(body.reason || ''), id, session.businessId);

    await recordAuditLog(db, {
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

    return NextResponse.json({ ok: true, id, status: decision });
  } catch (err) {
    return handleApiError(err);
  }
}
