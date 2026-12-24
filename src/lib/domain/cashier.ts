import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { DomainError, roundMoney } from '@/lib/utils/format';
import { recordAuditLog } from './audit';
import { createLossPreventionAlert } from './loss-prevention';
import { getOrCreateOpenShift } from './shifts';
import { assertBranchOperational } from './branches';

export interface CashierSessionSummary {
  id: string;
  businessId: string;
  branchId: string;
  departmentId: string;
  shiftId: string | null;
  cashierUserId: string;
  cashierName: string;
  openingCash: number;
  cashSales: number;
  cashRefunds: number;
  cashExpenses: number;
  expectedCash: number;
  actualCash: number | null;
  cashVariance: number;
  status: 'open' | 'closed';
  openedAt: string;
  closedAt: string | null;
  notes: string;
}

export async function findOpenCashierSessionId(
  db: DbClient,
  businessId: string,
  cashierUserId: string | null | undefined,
  departmentId?: string | null
): Promise<string | null> {
  if (!cashierUserId) return null;
  if (departmentId) {
    const deptRow = (await db
      .prepare(
        `SELECT id FROM cashier_sessions
         WHERE business_id = ? AND cashier_user_id = ? AND department_id = ? AND status = 'open'
         ORDER BY opened_at DESC LIMIT 1`
      )
      .get(businessId, cashierUserId, departmentId)) as { id: string } | undefined;
    if (deptRow) return deptRow.id;
  }

  const anyRow = (await db
    .prepare(
      `SELECT id FROM cashier_sessions
       WHERE business_id = ? AND cashier_user_id = ? AND status = 'open'
       ORDER BY opened_at DESC LIMIT 1`
    )
    .get(businessId, cashierUserId)) as { id: string } | undefined;

  return anyRow?.id ?? null;
}

export async function computeCashierDrawerMetrics(
  db: DbClient,
  sessionRow: Record<string, unknown>
): Promise<CashierSessionSummary> {
  const id = String(sessionRow.id);
  const businessId = String(sessionRow.business_id);
  const cashierUserId = String(sessionRow.cashier_user_id);
  const openingCash = roundMoney(Number(sessionRow.opening_cash || 0));

  if (sessionRow.status === 'closed') {
    return {
      id,
      businessId,
      branchId: String(sessionRow.branch_id),
      departmentId: String(sessionRow.department_id),
      shiftId: sessionRow.shift_id ? String(sessionRow.shift_id) : null,
      cashierUserId,
      cashierName: String(sessionRow.cashier_name),
      openingCash,
      cashSales: roundMoney(Number(sessionRow.cash_sales || 0)),
      cashRefunds: roundMoney(Number(sessionRow.cash_refunds || 0)),
      cashExpenses: roundMoney(Number(sessionRow.cash_expenses || 0)),
      expectedCash: roundMoney(Number(sessionRow.expected_cash || 0)),
      actualCash: sessionRow.actual_cash !== null ? roundMoney(Number(sessionRow.actual_cash)) : null,
      cashVariance: roundMoney(Number(sessionRow.cash_variance || 0)),
      status: 'closed',
      openedAt: String(sessionRow.opened_at),
      closedAt: sessionRow.closed_at ? String(sessionRow.closed_at) : null,
      notes: String(sessionRow.notes || ''),
    };
  }

  const payAgg = (await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN payment_method = 'cash' AND payment_type IN ('payment', 'deposit') THEN amount ELSE 0 END), 0) AS cash_sales,
         COALESCE(SUM(CASE WHEN payment_method = 'cash' AND payment_type IN ('refund', 'reversal') THEN ABS(amount) ELSE 0 END), 0) AS cash_refunds
       FROM payments
       WHERE business_id = ? AND status = 'completed'
         AND (cashier_session_id = ? OR (cashier_session_id IS NULL AND recorded_by_user_id = ? AND datetime(created_at) >= datetime(?)))`
    )
    .get(businessId, id, cashierUserId, String(sessionRow.opened_at))) as {
    cash_sales: number;
    cash_refunds: number;
  };

  const expAgg = (await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS cash_expenses
       FROM expenses
       WHERE business_id = ? AND payment_method = 'cash'
         AND (cashier_session_id = ? OR (cashier_session_id IS NULL AND recorded_by_user_id = ? AND datetime(created_at) >= datetime(?)))`
    )
    .get(businessId, id, cashierUserId, String(sessionRow.opened_at))) as { cash_expenses: number };

  const cashSales = roundMoney(payAgg.cash_sales || 0);
  const cashRefunds = roundMoney(payAgg.cash_refunds || 0);
  const cashExpenses = roundMoney(expAgg.cash_expenses || 0);
  const expectedCash = roundMoney(openingCash + cashSales - cashRefunds - cashExpenses);

  return {
    id,
    businessId,
    branchId: String(sessionRow.branch_id),
    departmentId: String(sessionRow.department_id),
    shiftId: sessionRow.shift_id ? String(sessionRow.shift_id) : null,
    cashierUserId,
    cashierName: String(sessionRow.cashier_name),
    openingCash,
    cashSales,
    cashRefunds,
    cashExpenses,
    expectedCash,
    actualCash: null,
    cashVariance: 0,
    status: 'open',
    openedAt: String(sessionRow.opened_at),
    closedAt: null,
    notes: String(sessionRow.notes || ''),
  };
}

export async function openCashierSession(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId: string;
    cashierUserId: string;
    cashierName: string;
    openingCash: number;
  }
): Promise<CashierSessionSummary> {
  const existing = (await db
    .prepare(
      `SELECT * FROM cashier_sessions
       WHERE business_id = ? AND department_id = ? AND cashier_user_id = ? AND status = 'open'
       LIMIT 1`
    )
    .get(params.businessId, params.departmentId, params.cashierUserId)) as Record<string, unknown> | undefined;

  if (existing) {
    throw new DomainError('You already have an open cashier drawer for this department.', 409, 'DRAWER_ALREADY_OPEN');
  }

  await assertBranchOperational(db, params.businessId, params.branchId, 'cashier sessions');

  const openingCash = roundMoney(Math.max(0, params.openingCash));
  const shift = await getOrCreateOpenShift(db, {
    businessId: params.businessId,
    branchId: params.branchId,
    departmentId: params.departmentId,
    openedByUserId: params.cashierUserId,
    openingCash,
  });

  const id = newId('csh');
  const openedAt = nowIso();
  await db
    .prepare(
      `INSERT INTO cashier_sessions
       (id, business_id, branch_id, department_id, shift_id, cashier_user_id, cashier_name, opening_cash, expected_cash, opened_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.businessId,
      params.branchId,
      params.departmentId,
      shift.id,
      params.cashierUserId,
      params.cashierName,
      openingCash,
      openingCash,
      openedAt
    );

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: params.branchId,
    departmentId: params.departmentId,
    actorUserId: params.cashierUserId,
    actorName: params.cashierName,
    action: 'cashier_session_opened',
    entityType: 'cashier_session',
    entityId: id,
    newValue: { openingCash },
  });

  const created = (await db.prepare(`SELECT * FROM cashier_sessions WHERE id = ?`).get(id)) as Record<string, unknown>;
  return computeCashierDrawerMetrics(db, created);
}

export async function recordCashierDrawerExpense(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId: string;
    cashierSessionId: string;
    cashierUserId: string;
    cashierName: string;
    category: string;
    description: string;
    amount: number;
  }
): Promise<string> {
  const session = (await db
    .prepare(`SELECT * FROM cashier_sessions WHERE id = ? AND business_id = ? AND status = 'open'`)
    .get(params.cashierSessionId, params.businessId)) as Record<string, unknown> | undefined;

  if (!session) {
    throw new DomainError('Open cashier drawer session not found', 404);
  }
  if (String(session.branch_id) !== params.branchId || String(session.department_id) !== params.departmentId) {
    throw new DomainError(
      'Cashier drawer session does not belong to the authorized branch and department.',
      403,
      'FORBIDDEN_BRANCH'
    );
  }
  if (params.amount <= 0 || !params.description.trim()) {
    throw new DomainError('Expense amount and description are required', 400);
  }

  const expId = newId('exp');
  await db
    .prepare(
      `INSERT INTO expenses (id, business_id, branch_id, department_id, category, description, amount, payment_method, expense_date, recorded_by_user_id, cashier_session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'cash', date('now'), ?, ?)`
    )
    .run(
      expId,
      params.businessId,
      params.branchId,
      params.departmentId,
      params.category || 'Drawer Payout',
      params.description.trim(),
      roundMoney(params.amount),
      params.cashierUserId,
      params.cashierSessionId
    );

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: params.branchId,
    departmentId: params.departmentId,
    actorUserId: params.cashierUserId,
    actorName: params.cashierName,
    action: 'cashier_petty_cash_expense',
    entityType: 'expense',
    entityId: expId,
    newValue: { amount: roundMoney(params.amount), description: params.description },
  });

  return expId;
}

export async function closeCashierSession(
  db: DbClient,
  params: {
    businessId: string;
    cashierSessionId: string;
    branchId?: string;
    departmentId?: string;
    closedByUserId: string;
    closedByName: string;
    actualCash: number;
    notes?: string;
  }
): Promise<CashierSessionSummary> {
  const sessionRow = (await db
    .prepare(`SELECT * FROM cashier_sessions WHERE id = ? AND business_id = ?`)
    .get(params.cashierSessionId, params.businessId)) as Record<string, unknown> | undefined;

  if (!sessionRow) {
    throw new DomainError('Cashier session not found', 404);
  }
  if (params.branchId && String(sessionRow.branch_id) !== params.branchId) {
    throw new DomainError('Cashier drawer session belongs to another branch.', 403, 'FORBIDDEN_BRANCH');
  }
  if (params.departmentId && String(sessionRow.department_id) !== params.departmentId) {
    throw new DomainError('Cashier drawer session belongs to another department.', 403, 'FORBIDDEN_DEPARTMENT');
  }
  if (sessionRow.status === 'closed') {
    throw new DomainError('Cashier session is already closed', 409);
  }

  const live = await computeCashierDrawerMetrics(db, sessionRow);
  const actualCash = roundMoney(Math.max(0, params.actualCash));
  const cashVariance = roundMoney(actualCash - live.expectedCash);
  const closedAt = nowIso();

  await db
    .prepare(
      `UPDATE cashier_sessions
       SET cash_sales = ?, cash_refunds = ?, cash_expenses = ?, expected_cash = ?,
           actual_cash = ?, cash_variance = ?, notes = ?, status = 'closed', closed_at = ?
       WHERE id = ?`
    )
    .run(
      live.cashSales,
      live.cashRefunds,
      live.cashExpenses,
      live.expectedCash,
      actualCash,
      cashVariance,
      params.notes ?? '',
      closedAt,
      live.id
    );

  if (Math.abs(cashVariance) >= 1) {
    await createLossPreventionAlert(db, {
      businessId: params.businessId,
      branchId: live.branchId,
      departmentId: live.departmentId,
      employeeUserId: live.cashierUserId,
      alertType: 'cashier_drawer_variance',
      riskLevel: cashVariance < 0 ? 'high' : 'medium',
      transactionRef: live.id,
      expectedValue: live.expectedCash,
      actualValue: actualCash,
      difference: cashVariance,
      explanation: `Cashier drawer discrepancy for ${live.cashierName}: Opening ${live.openingCash} + Cash Sales ${live.cashSales} - Refunds ${live.cashRefunds} - Expenses ${live.cashExpenses} = Expected ${live.expectedCash}, Actual counted ${actualCash} (Variance: ${cashVariance}).`,
    });
  }

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: live.branchId,
    departmentId: live.departmentId,
    actorUserId: params.closedByUserId,
    actorName: params.closedByName,
    action: 'cashier_session_closed',
    entityType: 'cashier_session',
    entityId: live.id,
    previousValue: { expectedCash: live.expectedCash },
    newValue: { actualCash, cashVariance },
  });

  const updated = (await db.prepare(`SELECT * FROM cashier_sessions WHERE id = ?`).get(live.id)) as Record<string, unknown>;
  return computeCashierDrawerMetrics(db, updated);
}
