import type { DbClient } from '@/lib/db/client';
import { getDb, newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import {
  buildSqlBranchFilter,
  isBranchAuthorized,
  resolveScopedBranchFilter,
  AuthError,
  type AuthSession,
  type TrustedEmployeeAuthority,
} from '@/lib/auth/session';
import { isCompanyWideManagementRole, PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from './audit';
import {
  assertSubscriptionAccess,
  assertTransactionalQuota,
  countOccupiedBranches,
} from '@/lib/saas/subscriptions';
import { DomainError, safeJsonParse } from '@/lib/utils/format';

export type BranchLifecycleStatus = 'active' | 'temporarily_closed' | 'archived';

export interface BranchSettings {
  allowCustomerOrders: boolean;
  allowReservations: boolean;
  allowDelivery: boolean;
  notes?: string;
}

export const DEFAULT_BRANCH_SETTINGS: BranchSettings = {
  allowCustomerOrders: true,
  allowReservations: true,
  allowDelivery: true,
};

function parseBranchSettings(raw: unknown): BranchSettings {
  const parsed = safeJsonParse<Record<string, unknown>>(raw, {});
  return {
    allowCustomerOrders: parsed.allowCustomerOrders !== false,
    allowReservations: parsed.allowReservations !== false,
    allowDelivery: parsed.allowDelivery !== false,
    ...(typeof parsed.notes === 'string' && parsed.notes.trim() ? { notes: parsed.notes.trim() } : {}),
  };
}

function serializeBranchSettings(raw: unknown, existingRaw?: unknown): string {
  const base = existingRaw ? parseBranchSettings(existingRaw) : { ...DEFAULT_BRANCH_SETTINGS };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return JSON.stringify(base);
  }
  const obj = raw as Record<string, unknown>;
  const next: BranchSettings = {
    allowCustomerOrders:
      obj.allowCustomerOrders !== undefined ? Boolean(obj.allowCustomerOrders) : base.allowCustomerOrders,
    allowReservations:
      obj.allowReservations !== undefined ? Boolean(obj.allowReservations) : base.allowReservations,
    allowDelivery: obj.allowDelivery !== undefined ? Boolean(obj.allowDelivery) : base.allowDelivery,
    ...(typeof obj.notes === 'string'
      ? obj.notes.trim()
        ? { notes: obj.notes.trim().slice(0, 500) }
        : {}
      : base.notes
        ? { notes: base.notes }
        : {}),
  };
  return JSON.stringify(next);
}

/**
 * Verifies a branch belongs to the specified business and is currently 'active' for new operational transactions.
 * Rejects temporarily_closed and archived branches while preserving existing historical records and settlements.
 */
export async function assertBranchOperational(
  db: DbClient,
  businessId: string,
  branchId: string,
  operationLabel = 'transactions',
  options?: { allowTemporarilyClosed?: boolean }
): Promise<{ id: string; name: string; status: BranchLifecycleStatus; settings: BranchSettings }> {
  const row = (await db
    .prepare(
      `SELECT id, business_id, name, status, is_active, closed_reason, settings_json
       FROM branches WHERE id = ? LIMIT 1`
    )
    .get(branchId)) as
    | {
        id: string;
        business_id: string;
        name: string;
        status?: string;
        is_active: number;
        closed_reason?: string;
        settings_json?: string;
      }
    | undefined;

  if (!row || String(row.business_id) !== businessId) {
    throw new DomainError('Selected branch does not exist for this business.', 404, 'BRANCH_NOT_FOUND');
  }

  const effectiveStatus = (
    row.status || (Number(row.is_active) === 1 ? 'active' : 'temporarily_closed')
  ) as BranchLifecycleStatus;

  if (effectiveStatus === 'archived') {
    throw new DomainError(
      `Branch "${row.name}" is archived and cannot accept new ${operationLabel}. Historical records remain preserved.`,
      403,
      'BRANCH_ARCHIVED'
    );
  }
  if (effectiveStatus === 'temporarily_closed' && !options?.allowTemporarilyClosed) {
    const reasonSuffix = row.closed_reason ? ` (${row.closed_reason})` : '';
    throw new DomainError(
      `Branch "${row.name}" is temporarily closed${reasonSuffix} and cannot accept new ${operationLabel}.`,
      403,
      'BRANCH_TEMPORARILY_CLOSED'
    );
  }

  return {
    id: String(row.id),
    name: String(row.name),
    status: effectiveStatus,
    settings: parseBranchSettings(row.settings_json),
  };
}

function assertCompanyWideBranchManageAuthority(caller: TrustedEmployeeAuthority): void {
  if (caller.isCeo) return;
  if (!caller.permissionsSet.has(PERMISSIONS.BRANCHES_MANAGE)) {
    throw new AuthError(`Missing required permission: ${PERMISSIONS.BRANCHES_MANAGE}`, 403, 'FORBIDDEN_PERMISSION');
  }
  if (!isCompanyWideManagementRole(caller)) {
    throw new AuthError(
      'Only the business CEO or an executive manager with company-wide branch management authority can perform this branch lifecycle action.',
      403,
      'FORBIDDEN_ROLE'
    );
  }
}

async function resolveValidBranchManagerUserId(
  tx: DbClient,
  businessId: string,
  managerUserId: unknown
): Promise<{ userId: string | null; fullName: string | null }> {
  if (managerUserId === undefined || managerUserId === null || String(managerUserId).trim() === '') {
    return { userId: null, fullName: null };
  }
  const targetUserId = String(managerUserId).trim();
  const row = (await tx
    .prepare(
      `SELECT u.id, u.full_name, u.portal_type, u.is_active, e.status AS emp_status, e.role
       FROM employees e
       JOIN users u ON u.id = e.user_id
       WHERE e.business_id = ? AND e.user_id = ?
       LIMIT 1`
    )
    .get(businessId, targetUserId)) as
    | { id: string; full_name: string; portal_type: string; is_active: number; emp_status: string; role: string }
    | undefined;

  if (!row || !row.is_active || row.emp_status !== 'active' || (row.portal_type !== 'staff' && row.portal_type !== 'ceo')) {
    throw new DomainError('Selected branch manager must be an active employee of this business.', 400, 'INVALID_BRANCH_MANAGER');
  }
  return { userId: String(row.id), fullName: String(row.full_name) };
}

export async function listBranchesWithSummary(
  client: DbClient,
  session: AuthSession,
  query?: { status?: string | null; search?: string | null }
) {
  const run = async (db: DbClient) => {
    const filter = await resolveScopedBranchFilter(session, null, 'list business branches', {
      allowCentralAccounting: false,
      tx: db,
    });
  const branchClause = buildSqlBranchFilter('b.id', filter);

  const sub = await assertSubscriptionAccess(db, session.businessId!, { allowDuringRestricted: true });
  const occupiedCount = await countOccupiedBranches(db, session.businessId!);

  const params: unknown[] = [session.businessId!, ...branchClause.args];
  let statusFilterClause = '';
  const requestedStatus = query?.status ? String(query.status).trim() : '';
  if (requestedStatus && ['active', 'temporarily_closed', 'archived'].includes(requestedStatus)) {
    statusFilterClause = `AND b.status = ?`;
    params.push(requestedStatus);
  }

  const rows = (await db
    .prepare(
      `SELECT b.*,
              mgr.full_name AS manager_name,
              mgr.email AS manager_email,
              (SELECT COUNT(*) FROM employees e
               JOIN businesses bx ON bx.id = e.business_id
               LEFT JOIN users ux ON ux.id = e.user_id
               WHERE e.business_id = b.business_id
                 AND e.branch_id = b.id
                 AND e.status = 'active'
                 AND NOT (
                   bx.owner_user_id IS NOT NULL
                   AND e.user_id = bx.owner_user_id
                   AND e.role = 'ceo'
                   AND COALESCE(ux.portal_type, '') = 'ceo'
                 )) AS staff_count,
              (SELECT COUNT(*) FROM departments d
               WHERE d.business_id = b.business_id AND d.branch_id = b.id AND d.is_active = 1) AS active_department_count
       FROM branches b
       LEFT JOIN users mgr ON mgr.id = b.manager_user_id
       WHERE b.business_id = ? ${branchClause.clause} ${statusFilterClause}
       ORDER BY b.is_primary DESC,
                CASE b.status WHEN 'active' THEN 1 WHEN 'temporarily_closed' THEN 2 ELSE 3 END,
                b.created_at ASC`
    )
    .all(...params)) as Array<Record<string, unknown>>;

  const searchTerm = (query?.search || '').trim().toLowerCase();
  const mapped = rows
    .map((r): Record<string, unknown> => ({
      ...r,
      settings: parseBranchSettings(r.settings_json),
      staff_count: Number(r.staff_count || 0),
      active_department_count: Number(r.active_department_count || 0),
    }))
    .filter((r) => {
      if (!searchTerm) return true;
      const haystack = `${r.name || ''} ${r.code || ''} ${r.city || ''} ${r.state || ''} ${r.manager_name || ''}`.toLowerCase();
      return haystack.includes(searchTerm);
    });

  // Compute overview counts across all authorized branches (unfiltered by search/status pill)
  const countRows = (await db
    .prepare(
      `SELECT b.status, COUNT(*) AS cnt
       FROM branches b
       WHERE b.business_id = ? ${branchClause.clause}
       GROUP BY b.status`
    )
    .all(session.businessId!, ...branchClause.args)) as Array<{ status: string; cnt: number }>;

  let activeCount = 0;
  let closedCount = 0;
  let archivedCount = 0;
  for (const cr of countRows) {
    if (cr.status === 'active') activeCount += Number(cr.cnt || 0);
    else if (cr.status === 'temporarily_closed') closedCount += Number(cr.cnt || 0);
    else if (cr.status === 'archived') archivedCount += Number(cr.cnt || 0);
  }

  return {
    branches: mapped,
    overview: {
      totalBranches: activeCount + closedCount + archivedCount,
      activeBranches: activeCount,
      temporarilyClosedBranches: closedCount,
      archivedBranches: archivedCount,
      occupiedSlots: occupiedCount,
      maxBranches: sub.maxBranches,
      availableSlots: Math.max(0, sub.maxBranches - occupiedCount),
      planCode: sub.planCode,
      planName: sub.planName,
    },
  };
  };
  if (client.dialect === 'postgres' && !client.rlsContext && session.businessId) {
    return withTenantTransaction(session.businessId, run);
  }
  return run(client);
}

export async function inspectBranchDeletionBlockers(
  db: DbClient,
  businessId: string,
  branchId: string
): Promise<{ blockers: Array<{ category: string; table: string; count: number; label: string }>; canDelete: boolean }> {
  const checks: Array<{ category: string; table: string; sql: string; args: unknown[]; label: string }> = [
    { category: 'audit', table: 'audit_logs', sql: `SELECT COUNT(*) AS cnt FROM audit_logs WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'immutable audit log entries' },
    { category: 'financial', table: 'orders', sql: `SELECT COUNT(*) AS cnt FROM orders WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'orders' },
    { category: 'financial', table: 'payments', sql: `SELECT COUNT(*) AS cnt FROM payments WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'payment records' },
    { category: 'financial', table: 'customer_folios', sql: `SELECT COUNT(*) AS cnt FROM customer_folios WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'customer folios' },
    { category: 'financial', table: 'folio_charges', sql: `SELECT COUNT(*) AS cnt FROM folio_charges WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'folio charges' },
    { category: 'financial', table: 'expenses', sql: `SELECT COUNT(*) AS cnt FROM expenses WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'expense records' },
    { category: 'financial', table: 'daily_closing_reports', sql: `SELECT COUNT(*) AS cnt FROM daily_closing_reports WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'daily closing reports' },
    { category: 'financial', table: 'bank_transfer_submissions', sql: `SELECT COUNT(*) AS cnt FROM bank_transfer_submissions WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'bank transfer submissions' },
    { category: 'financial', table: 'payroll_runs', sql: `SELECT COUNT(*) AS cnt FROM payroll_runs WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'payroll runs' },
    { category: 'hospitality', table: 'reservations', sql: `SELECT COUNT(*) AS cnt FROM reservations WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'reservations' },
    { category: 'hospitality', table: 'rooms', sql: `SELECT COUNT(*) AS cnt FROM rooms WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'hotel rooms' },
    { category: 'hospitality', table: 'room_categories', sql: `SELECT COUNT(*) AS cnt FROM room_categories WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'room categories' },
    { category: 'hospitality', table: 'tables', sql: `SELECT COUNT(*) AS cnt FROM tables WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'tables / QR stations' },
    { category: 'hospitality', table: 'housekeeping_tasks', sql: `SELECT COUNT(*) AS cnt FROM housekeeping_tasks WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'housekeeping tasks' },
    { category: 'hospitality', table: 'maintenance_requests', sql: `SELECT COUNT(*) AS cnt FROM maintenance_requests WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'maintenance requests' },
    { category: 'hospitality', table: 'room_seasonal_rates', sql: `SELECT COUNT(*) AS cnt FROM room_seasonal_rates WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'room seasonal rates' },
    { category: 'operations', table: 'departments', sql: `SELECT COUNT(*) AS cnt FROM departments WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'departments' },
    { category: 'operations', table: 'department_orders', sql: `SELECT COUNT(*) AS cnt FROM department_orders WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'department orders' },
    { category: 'operations', table: 'shifts', sql: `SELECT COUNT(*) AS cnt FROM shifts WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'department shifts' },
    { category: 'operations', table: 'cashier_sessions', sql: `SELECT COUNT(*) AS cnt FROM cashier_sessions WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'cashier sessions' },
    { category: 'operations', table: 'approval_requests', sql: `SELECT COUNT(*) AS cnt FROM approval_requests WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'approval requests' },
    { category: 'operations', table: 'loss_prevention_alerts', sql: `SELECT COUNT(*) AS cnt FROM loss_prevention_alerts WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'loss prevention alerts' },
    { category: 'inventory', table: 'products', sql: `SELECT COUNT(*) AS cnt FROM products WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'inventory/menu products' },
    { category: 'inventory', table: 'stock_movements', sql: `SELECT COUNT(*) AS cnt FROM stock_movements WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'stock movements' },
    { category: 'inventory', table: 'stock_count_audits', sql: `SELECT COUNT(*) AS cnt FROM stock_count_audits WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'stock count audits' },
    { category: 'inventory', table: 'purchase_orders', sql: `SELECT COUNT(*) AS cnt FROM purchase_orders WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'purchase orders' },
    { category: 'inventory', table: 'purchase_requests', sql: `SELECT COUNT(*) AS cnt FROM purchase_requests WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'purchase requests' },
    { category: 'inventory', table: 'supplier_invoices', sql: `SELECT COUNT(*) AS cnt FROM supplier_invoices WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'supplier invoices' },
    { category: 'staff', table: 'employees', sql: `SELECT COUNT(*) AS cnt FROM employees WHERE business_id = ? AND (branch_id = ? OR delegated_branches_json LIKE ?)`, args: [businessId, branchId, `%"${branchId}"%`], label: 'assigned or delegated employees' },
    { category: 'staff', table: 'employee_attendance', sql: `SELECT COUNT(*) AS cnt FROM employee_attendance WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'attendance logs' },
    { category: 'staff', table: 'employee_shift_schedules', sql: `SELECT COUNT(*) AS cnt FROM employee_shift_schedules WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'shift schedules' },
    { category: 'delivery', table: 'riders', sql: `SELECT COUNT(*) AS cnt FROM riders WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'assigned riders' },
    { category: 'delivery', table: 'delivery_zones', sql: `SELECT COUNT(*) AS cnt FROM delivery_zones WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'delivery zones' },
    { category: 'delivery', table: 'deliveries', sql: `SELECT COUNT(*) AS cnt FROM deliveries WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'deliveries' },
    { category: 'delivery', table: 'rider_cash_ledger', sql: `SELECT COUNT(*) AS cnt FROM rider_cash_ledger WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'rider cash ledger entries' },
    { category: 'banking', table: 'business_bank_accounts', sql: `SELECT COUNT(*) AS cnt FROM business_bank_accounts WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'settlement bank accounts' },
    { category: 'banking', table: 'virtual_payment_accounts', sql: `SELECT COUNT(*) AS cnt FROM virtual_payment_accounts WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'virtual payment accounts' },
    { category: 'menu', table: 'meal_periods', sql: `SELECT COUNT(*) AS cnt FROM meal_periods WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'meal periods' },
    { category: 'menu', table: 'menu_schedules', sql: `SELECT COUNT(*) AS cnt FROM menu_schedules WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'menu schedules' },
    { category: 'menu', table: 'special_menu_overrides', sql: `SELECT COUNT(*) AS cnt FROM special_menu_overrides WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'special menu overrides' },
    { category: 'menu', table: 'menu_publish_logs', sql: `SELECT COUNT(*) AS cnt FROM menu_publish_logs WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'menu publish logs' },
    { category: 'auth', table: 'sessions', sql: `SELECT COUNT(*) AS cnt FROM sessions WHERE business_id = ? AND branch_id = ?`, args: [businessId, branchId], label: 'session history references' },
  ];

  const blockers: Array<{ category: string; table: string; count: number; label: string }> = [];
  for (const c of checks) {
    const row = (await db.prepare(c.sql).get(...c.args)) as { cnt?: number } | undefined;
    const count = Number(row?.cnt || 0);
    if (count > 0) {
      blockers.push({ category: c.category, table: c.table, count, label: c.label });
    }
  }

  return { blockers, canDelete: blockers.length === 0 };
}

export async function getBranchDetail(
  client: DbClient,
  session: AuthSession,
  branchId: string
) {
  const run = async (db: DbClient) => {
    const businessId = session.businessId!;
  const branch = (await db
    .prepare(
      `SELECT b.*, mgr.full_name AS manager_name, mgr.email AS manager_email,
              cu.full_name AS closed_by_name, ru.full_name AS reopened_by_name, au.full_name AS archived_by_name
       FROM branches b
       LEFT JOIN users mgr ON mgr.id = b.manager_user_id
       LEFT JOIN users cu ON cu.id = b.closed_by_user_id
       LEFT JOIN users ru ON ru.id = b.reopened_by_user_id
       LEFT JOIN users au ON au.id = b.archived_by_user_id
       WHERE b.id = ? AND b.business_id = ?
       LIMIT 1`
    )
    .get(branchId, businessId)) as Record<string, unknown> | undefined;

  if (!branch) {
    throw new DomainError('Branch not found', 404, 'BRANCH_NOT_FOUND');
  }

  if (!isBranchAuthorized(session, branchId)) {
    throw new AuthError('Access restricted to your assigned branch(es)', 403, 'FORBIDDEN_BRANCH');
  }

  const [staffRows, deptRows, opsSummaryRow, auditRows, delCheck, sub] = await Promise.all([
    db
      .prepare(
        `SELECT e.id, e.user_id, u.full_name, u.email, e.role, e.status, e.branch_id, e.delegated_branches_json, d.name AS department_name
         FROM employees e
         JOIN users u ON u.id = e.user_id
         LEFT JOIN departments d ON d.id = e.department_id
         WHERE e.business_id = ?
           AND (e.branch_id = ? OR e.delegated_branches_json LIKE ?)
         ORDER BY CASE WHEN e.status = 'active' THEN 0 ELSE 1 END, u.full_name ASC`
      )
      .all(businessId, branchId, `%"${branchId}"%`),
    db
      .prepare(
        `SELECT id, name, type, status, is_active, created_at
         FROM departments WHERE business_id = ? AND branch_id = ?
         ORDER BY is_active DESC, name ASC`
      )
      .all(businessId, branchId),
    db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM rooms WHERE business_id = ? AND branch_id = ? AND is_active = 1) AS rooms_count,
           (SELECT COUNT(*) FROM tables WHERE business_id = ? AND branch_id = ?) AS tables_count,
           (SELECT COUNT(*) FROM orders WHERE business_id = ? AND branch_id = ? AND status NOT IN ('completed','cancelled','rejected')) AS open_orders_count,
           (SELECT COUNT(*) FROM reservations WHERE business_id = ? AND branch_id = ? AND status IN ('pending','confirmed','checked_in')) AS active_bookings_count,
           (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE business_id = ? AND branch_id = ? AND status = 'completed' AND payment_type IN ('payment','deposit')) AS total_revenue,
           (SELECT COALESCE(SUM(amount), 0) FROM expenses WHERE business_id = ? AND branch_id = ?) AS total_expenses`
      )
      .get(
        businessId, branchId,
        businessId, branchId,
        businessId, branchId,
        businessId, branchId,
        businessId, branchId,
        businessId, branchId
      ) as Promise<Record<string, unknown>>,
    withTenantTransaction(businessId, async (tx) =>
      tx
        .prepare(
          `SELECT id, actor_user_id, actor_name, action, entity_type, entity_id, previous_value_json, new_value_json, created_at
           FROM audit_logs
           WHERE business_id = ? AND (branch_id = ? OR (entity_type = 'branch' AND entity_id = ?))
           ORDER BY created_at DESC
           LIMIT 50`
        )
        .all(businessId, branchId, branchId)
    ),
    withTenantTransaction(businessId, async (tx) =>
      inspectBranchDeletionBlockers(tx, businessId, branchId)
    ),
    assertSubscriptionAccess(db, businessId, { allowDuringRestricted: true }),
  ]);

  const branchStatus = String(branch.status || 'active');
  const [activeBranches, occupiedBranches] = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM branches WHERE business_id = ? AND status = 'active'`)
      .get(businessId)
      .then((r) => Number((r as { cnt?: number } | undefined)?.cnt || 0)),
    countOccupiedBranches(db, businessId),
  ]);

  return {
    branch: {
      ...branch,
      settings: parseBranchSettings(branch.settings_json),
    },
    staff: staffRows,
    departments: deptRows,
    summary: opsSummaryRow,
    auditHistory: auditRows,
    eligibility: {
      canEdit: branchStatus !== 'archived',
      canTemporarilyClose: branchStatus === 'active',
      canReopen: branchStatus === 'temporarily_closed' && occupiedBranches <= sub.maxBranches && activeBranches < sub.maxBranches,
      reopenBlockedReason:
        branchStatus === 'archived'
          ? 'Archived branches cannot be reopened.'
          : branchStatus === 'active'
            ? 'Branch is already active.'
            : occupiedBranches > sub.maxBranches
              ? `Occupied branch slots (${occupiedBranches}/${sub.maxBranches} active + temporarily closed) exceed your ${sub.planName} plan limit. Archive unused branches or upgrade before reopening.`
              : activeBranches >= sub.maxBranches
                ? `Active branch limit (${activeBranches}/${sub.maxBranches}) reached on ${sub.planName} plan. Upgrade subscription to reopen.`
                : null,
      canArchive: branchStatus !== 'archived' && Number(branch.is_primary || 0) !== 1,
      archiveBlockedReason:
        Number(branch.is_primary || 0) === 1
          ? 'The primary flagship branch cannot be archived. Assign another active branch as primary first or temporarily close this branch.'
          : branchStatus === 'archived'
            ? 'Branch is already archived.'
            : null,
      canDelete: Number(branch.is_primary || 0) !== 1 && delCheck.canDelete,
      deleteBlockers: delCheck.blockers,
    },
  };
  };
  if (client.dialect === 'postgres' && !client.rlsContext && session.businessId) {
    return withTenantTransaction(session.businessId, run);
  }
  return run(client);
}

export async function createBranchForBusiness(
  session: AuthSession,
  caller: TrustedEmployeeAuthority,
  body: Record<string, unknown>
) {
  assertCompanyWideBranchManageAuthority(caller);
  const businessId = session.businessId!;

  const name = String(body.name || '').trim();
  const rawCode = String(body.code || `BR-${Math.floor(100 + Math.random() * 900)}`).trim().toUpperCase();
  const code = rawCode.replace(/[^A-Z0-9_-]/g, '');
  const address = String(body.address || '').trim();
  const city = String(body.city || '').trim();
  const state = String(body.state || city).trim();
  const country = String(body.country || 'Nigeria').trim();
  const phone = String(body.phone || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const description = String(body.description || '').trim();
  const operatingHours = String(body.operatingHours || body.operating_hours || '').trim();
  const timezone = String(body.timezone || 'Africa/Lagos').trim();
  const closingTime = String(body.closingTime || body.closing_time || '00:00').trim();
  const settingsJson = serializeBranchSettings(body.settings);

  if (!name || !address || !city || !country) {
    throw new DomainError('Branch name, address, city, and country are required.', 400);
  }
  if (!code || code.length < 2 || code.length > 24) {
    throw new DomainError('Branch code must be 2–24 alphanumeric, hyphen, or underscore characters.', 400);
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new DomainError('Please enter a valid branch email address.', 400);
  }

  await getDb();
  const id = newId('br');

  await withTenantTransaction(businessId, async (tx) => {
    await assertTransactionalQuota(tx, businessId, { checkBranchLimit: true });

    const dupCode = await tx
      .prepare(`SELECT id FROM branches WHERE business_id = ? AND UPPER(code) = UPPER(?) LIMIT 1`)
      .get(businessId, code);
    if (dupCode) {
      throw new DomainError(`A branch with code "${code}" already exists in your business.`, 409, 'DUPLICATE_BRANCH_CODE');
    }

    const mgr = await resolveValidBranchManagerUserId(tx, businessId, body.managerUserId ?? body.manager_user_id);

    await tx
      .prepare(
        `INSERT INTO branches (
           id, business_id, name, code, address, city, state, country,
           phone, email, description, operating_hours, manager_user_id, settings_json,
           timezone, closing_time, is_primary, is_active, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 'active')`
      )
      .run(
        id,
        businessId,
        name,
        code,
        address,
        city,
        state,
        country,
        phone,
        email,
        description,
        operatingHours,
        mgr.userId,
        settingsJson,
        timezone,
        closingTime
      );

    await recordAuditLog(tx, {
      businessId,
      branchId: id,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'branch_created',
      entityType: 'branch',
      entityId: id,
      newValue: {
        name,
        code,
        city,
        state,
        country,
        phone,
        email,
        managerUserId: mgr.userId,
        managerName: mgr.fullName,
        timezone,
        closingTime,
        operatingHours,
        status: 'active',
      },
    });
  });

  return { id, name, code, status: 'active' as const };
}

export async function updateBranchDetailsForBusiness(
  session: AuthSession,
  caller: TrustedEmployeeAuthority,
  branchId: string,
  body: Record<string, unknown>
) {
  assertCompanyWideBranchManageAuthority(caller);
  const businessId = session.businessId!;
  await getDb();

  await withTenantTransaction(businessId, async (tx) => {
    await assertTransactionalQuota(tx, businessId);

    const existing = (await tx
      .prepare(`SELECT * FROM branches WHERE id = ? AND business_id = ? LIMIT 1${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`)
      .get(branchId, businessId)) as Record<string, unknown> | undefined;
    if (!existing) {
      throw new DomainError('Branch not found', 404, 'BRANCH_NOT_FOUND');
    }
    if (String(existing.status || 'active') === 'archived') {
      throw new DomainError('Archived branches are locked and cannot be edited.', 409, 'BRANCH_ARCHIVED');
    }

    const nextCodeRaw = body.code !== undefined ? String(body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '') : String(existing.code);
    if (!nextCodeRaw || nextCodeRaw.length < 2 || nextCodeRaw.length > 24) {
      throw new DomainError('Branch code must be 2–24 alphanumeric, hyphen, or underscore characters.', 400);
    }
    if (nextCodeRaw !== String(existing.code).toUpperCase()) {
      const dup = await tx
        .prepare(`SELECT id FROM branches WHERE business_id = ? AND UPPER(code) = UPPER(?) AND id != ? LIMIT 1`)
        .get(businessId, nextCodeRaw, branchId);
      if (dup) {
        throw new DomainError(`A branch with code "${nextCodeRaw}" already exists in your business.`, 409, 'DUPLICATE_BRANCH_CODE');
      }
    }

    const nextEmail = body.email !== undefined ? String(body.email || '').trim().toLowerCase() : String(existing.email || '');
    if (nextEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
      throw new DomainError('Please enter a valid branch email address.', 400);
    }

    let nextManagerUserId = (existing.manager_user_id ? String(existing.manager_user_id) : null) as string | null;
    let nextManagerName: string | null = null;
    if (body.managerUserId !== undefined || body.manager_user_id !== undefined) {
      const mgr = await resolveValidBranchManagerUserId(tx, businessId, body.managerUserId ?? body.manager_user_id);
      nextManagerUserId = mgr.userId;
      nextManagerName = mgr.fullName;
    }

    const nextSettingsJson =
      body.settings !== undefined
        ? serializeBranchSettings(body.settings, existing.settings_json)
        : String(existing.settings_json || '{}');

    const now = nowIso();
    const setPrimary = body.isPrimary === true && Number(existing.is_primary || 0) !== 1 && String(existing.status || 'active') === 'active';
    if (setPrimary) {
      await tx.prepare(`UPDATE branches SET is_primary = 0, updated_at = ? WHERE business_id = ? AND is_primary = 1`).run(now, businessId);
    }

    await tx
      .prepare(
        `UPDATE branches SET
           name = ?,
           code = ?,
           address = ?,
           city = ?,
           state = ?,
           country = ?,
           phone = ?,
           email = ?,
           description = ?,
           operating_hours = ?,
           manager_user_id = ?,
           settings_json = ?,
           closing_time = ?,
           timezone = ?,
           is_primary = ?,
           updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(
        body.name !== undefined ? String(body.name || '').trim() || String(existing.name) : String(existing.name),
        nextCodeRaw,
        body.address !== undefined ? String(body.address || '').trim() || String(existing.address) : String(existing.address),
        body.city !== undefined ? String(body.city || '').trim() || String(existing.city) : String(existing.city),
        body.state !== undefined ? String(body.state || '').trim() || String(existing.state) : String(existing.state),
        body.country !== undefined ? String(body.country || '').trim() || String(existing.country) : String(existing.country),
        body.phone !== undefined ? String(body.phone || '').trim() : String(existing.phone || ''),
        nextEmail,
        body.description !== undefined ? String(body.description || '').trim() : String(existing.description || ''),
        body.operatingHours !== undefined || body.operating_hours !== undefined
          ? String(body.operatingHours ?? body.operating_hours ?? '').trim()
          : String(existing.operating_hours || ''),
        nextManagerUserId,
        nextSettingsJson,
        body.closingTime !== undefined || body.closing_time !== undefined
          ? String(body.closingTime ?? body.closing_time ?? '00:00').trim()
          : String(existing.closing_time || '00:00'),
        body.timezone !== undefined ? String(body.timezone || 'Africa/Lagos').trim() : String(existing.timezone || 'Africa/Lagos'),
        setPrimary ? 1 : Number(existing.is_primary || 0),
        now,
        branchId,
        businessId
      );

    await recordAuditLog(tx, {
      businessId,
      branchId,
      actorUserId: session.userId,
      actorName: session.fullName,
      action:
        nextManagerUserId !== (existing.manager_user_id ? String(existing.manager_user_id) : null)
          ? 'branch_manager_updated'
          : 'branch_updated',
      entityType: 'branch',
      entityId: branchId,
      previousValue: {
        name: existing.name,
        code: existing.code,
        city: existing.city,
        state: existing.state,
        country: existing.country,
        phone: existing.phone,
        email: existing.email,
        managerUserId: existing.manager_user_id,
        timezone: existing.timezone,
        closingTime: existing.closing_time,
        operatingHours: existing.operating_hours,
        isPrimary: existing.is_primary,
      },
      newValue: {
        ...body,
        code: nextCodeRaw,
        managerUserId: nextManagerUserId,
        ...(nextManagerName ? { managerName: nextManagerName } : {}),
        reason: typeof body.reason === 'string' ? body.reason.trim() : undefined,
      },
    });
  });

  return { ok: true };
}

export async function temporarilyCloseBranchForBusiness(
  session: AuthSession,
  caller: TrustedEmployeeAuthority,
  branchId: string,
  reasonInput: string
) {
  assertCompanyWideBranchManageAuthority(caller);
  const businessId = session.businessId!;
  const reason = reasonInput.trim();
  if (!reason) {
    throw new DomainError('A closure reason is required to temporarily close a branch.', 400);
  }

  await getDb();
  const now = nowIso();

  await withTenantTransaction(businessId, async (tx) => {
    await assertTransactionalQuota(tx, businessId);
    const existing = (await tx
      .prepare(`SELECT * FROM branches WHERE id = ? AND business_id = ? LIMIT 1${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`)
      .get(branchId, businessId)) as Record<string, unknown> | undefined;
    if (!existing) {
      throw new DomainError('Branch not found', 404, 'BRANCH_NOT_FOUND');
    }
    const currentStatus = String(existing.status || 'active');
    if (currentStatus === 'archived') {
      throw new DomainError('Archived branches cannot be temporarily closed.', 409, 'BRANCH_ARCHIVED');
    }
    if (currentStatus === 'temporarily_closed') {
      throw new DomainError('Branch is already temporarily closed.', 409, 'BRANCH_ALREADY_CLOSED');
    }

    const closeUpd = await tx
      .prepare(
        `UPDATE branches
         SET status = 'temporarily_closed',
             is_active = 0,
             closed_reason = ?,
             closed_at = ?,
             closed_by_user_id = ?,
             updated_at = ?
         WHERE id = ? AND business_id = ? AND status = 'active'`
      )
      .run(reason, now, session.userId, now, branchId, businessId);
    if (Number(closeUpd.changes || 0) === 0) {
      throw new DomainError('Branch lifecycle state changed concurrently; reload and retry.', 409, 'BRANCH_CONFLICT');
    }

    await recordAuditLog(tx, {
      businessId,
      branchId,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'branch_temporarily_closed',
      entityType: 'branch',
      entityId: branchId,
      previousValue: { status: currentStatus, isActive: existing.is_active },
      newValue: {
        status: 'temporarily_closed',
        isActive: 0,
        reason,
        closedAt: now,
        closedByUserId: session.userId,
      },
    });
  });

  return { ok: true, status: 'temporarily_closed' as const, closedAt: now, reason };
}

export async function reopenBranchForBusiness(
  session: AuthSession,
  caller: TrustedEmployeeAuthority,
  branchId: string,
  reasonInput?: string
) {
  assertCompanyWideBranchManageAuthority(caller);
  const businessId = session.businessId!;
  const reason = (reasonInput || '').trim() || 'Branch reopened for operations';

  await getDb();
  const now = nowIso();

  await withTenantTransaction(businessId, async (tx) => {
    // Acquire business lock BEFORE branch row lock to keep lock order identical to archive/create/close.
    await assertTransactionalQuota(tx, businessId);

    const existing = (await tx
      .prepare(`SELECT * FROM branches WHERE id = ? AND business_id = ? LIMIT 1${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`)
      .get(branchId, businessId)) as Record<string, unknown> | undefined;
    if (!existing) {
      throw new DomainError('Branch not found', 404, 'BRANCH_NOT_FOUND');
    }

    const currentStatus = String(existing.status || 'active');
    if (currentStatus === 'archived') {
      throw new DomainError(
        'Archived branches cannot be reopened. Historical records remain intact; create a new branch instead.',
        409,
        'BRANCH_ARCHIVED'
      );
    }
    if (currentStatus === 'active') {
      throw new DomainError('Branch is already active.', 409, 'BRANCH_ALREADY_ACTIVE');
    }

    if (
      !String(existing.name || '').trim() ||
      !String(existing.code || '').trim() ||
      !String(existing.address || '').trim() ||
      !String(existing.city || '').trim() ||
      !String(existing.country || '').trim() ||
      !String(existing.timezone || '').trim()
    ) {
      throw new DomainError(
        'Branch operational configuration is incomplete (name, code, address, city, country, and timezone required before reopening).',
        400,
        'INVALID_BRANCH_CONFIG'
      );
    }

    await assertTransactionalQuota(tx, businessId, { checkBranchReopenLimit: true });

    const reopenUpd = await tx
      .prepare(
        `UPDATE branches
         SET status = 'active',
             is_active = 1,
             reopened_at = ?,
             reopened_by_user_id = ?,
             updated_at = ?
         WHERE id = ? AND business_id = ? AND status = 'temporarily_closed'`
      )
      .run(now, session.userId, now, branchId, businessId);
    if (Number(reopenUpd.changes || 0) === 0) {
      throw new DomainError(
        'Branch state changed concurrently (for example, it was archived) and could not be reopened.',
        409,
        'BRANCH_CONFLICT'
      );
    }

    await recordAuditLog(tx, {
      businessId,
      branchId,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'branch_reopened',
      entityType: 'branch',
      entityId: branchId,
      previousValue: {
        status: currentStatus,
        isActive: existing.is_active,
        closedReason: existing.closed_reason,
      },
      newValue: {
        status: 'active',
        isActive: 1,
        reason,
        reopenedAt: now,
        reopenedByUserId: session.userId,
      },
    });
  });

  return { ok: true, status: 'active' as const, reopenedAt: now };
}

export async function archiveBranchForBusiness(
  session: AuthSession,
  caller: TrustedEmployeeAuthority,
  branchId: string,
  reasonInput: string,
  confirm: boolean
) {
  assertCompanyWideBranchManageAuthority(caller);
  const businessId = session.businessId!;
  const reason = reasonInput.trim();
  if (!reason) {
    throw new DomainError('An archive reason is required.', 400);
  }
  if (!confirm) {
    throw new DomainError('Explicit confirmation is required to archive a branch.', 400);
  }

  await getDb();
  const now = nowIso();

  await withTenantTransaction(businessId, async (tx) => {
    await assertTransactionalQuota(tx, businessId);

    const existing = (await tx
      .prepare(`SELECT * FROM branches WHERE id = ? AND business_id = ? LIMIT 1${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`)
      .get(branchId, businessId)) as Record<string, unknown> | undefined;
    if (!existing) {
      throw new DomainError('Branch not found', 404, 'BRANCH_NOT_FOUND');
    }

    const currentStatus = String(existing.status || 'active');
    if (currentStatus === 'archived') {
      throw new DomainError('Branch is already archived.', 409, 'BRANCH_ALREADY_ARCHIVED');
    }
    if (Number(existing.is_primary || 0) === 1) {
      throw new DomainError(
        'The primary branch cannot be archived directly. Designate another active branch as primary first, or temporarily close this branch.',
        409,
        'PRIMARY_BRANCH_PROTECTED'
      );
    }

    const openShift = await tx
      .prepare(`SELECT id FROM shifts WHERE business_id = ? AND branch_id = ? AND status = 'open' LIMIT 1`)
      .get(businessId, branchId);
    if (openShift) {
      throw new DomainError('Close all open department shifts in this branch before archiving it.', 409, 'OPEN_SHIFTS_EXIST');
    }

    const archiveUpd = await tx
      .prepare(
        `UPDATE branches
         SET status = 'archived',
             is_active = 0,
             archive_reason = ?,
             archived_at = ?,
             archived_by_user_id = ?,
             updated_at = ?
         WHERE id = ? AND business_id = ? AND status IN ('active', 'temporarily_closed')`
      )
      .run(reason, now, session.userId, now, branchId, businessId);
    if (Number(archiveUpd.changes || 0) === 0) {
      throw new DomainError('Branch state changed concurrently and could not be archived.', 409, 'BRANCH_CONFLICT');
    }

    await recordAuditLog(tx, {
      businessId,
      branchId,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'branch_archived',
      entityType: 'branch',
      entityId: branchId,
      previousValue: { status: currentStatus, isActive: existing.is_active },
      newValue: {
        status: 'archived',
        isActive: 0,
        reason,
        archivedAt: now,
        archivedByUserId: session.userId,
      },
    });
  });

  return { ok: true, status: 'archived' as const, archivedAt: now, reason };
}

export type DeleteBranchResult =
  | { blocked: true; blockers: Array<{ category: string; table: string; count: number; label: string }>; message: string }
  | { blocked: false; deleted: true; branchId: string };

export async function permanentlyDeleteBranchForBusiness(
  session: AuthSession,
  caller: TrustedEmployeeAuthority,
  branchId: string,
  reasonInput?: string
): Promise<DeleteBranchResult> {
  assertCompanyWideBranchManageAuthority(caller);
  const businessId = session.businessId!;
  const reason = (reasonInput || '').trim() || 'Permanent branch removal';
  await getDb();

  let blockedResult: DeleteBranchResult | null = null;

  await withTenantTransaction(businessId, async (tx) => {
    await assertTransactionalQuota(tx, businessId);

    // Lock the branch row FOR UPDATE on Postgres before checking blockers so concurrent FK child inserts block/serialize cleanly.
    const existing = (await tx
      .prepare(`SELECT * FROM branches WHERE id = ? AND business_id = ? LIMIT 1${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`)
      .get(branchId, businessId)) as Record<string, unknown> | undefined;
    if (!existing) {
      throw new DomainError('Branch not found', 404, 'BRANCH_NOT_FOUND');
    }

    if (Number(existing.is_primary || 0) === 1) {
      throw new DomainError(
        'The primary flagship branch cannot be permanently deleted. Use Temporary Closure instead.',
        409,
        'PRIMARY_BRANCH_PROTECTED'
      );
    }

    const { blockers, canDelete } = await inspectBranchDeletionBlockers(tx, businessId, branchId);
    if (!canDelete) {
      const summary = blockers
        .slice(0, 6)
        .map((b) => `${b.count} ${b.label}`)
        .join(', ');
      const message = `Cannot permanently delete branch "${existing.name}": protected historical or operational records exist (${summary}${blockers.length > 6 ? `, +${blockers.length - 6} more` : ''}). Archive the branch instead to retire it while preserving history.`;

      await recordAuditLog(tx, {
        businessId,
        branchId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'branch_delete_blocked',
        entityType: 'branch',
        entityId: branchId,
        newValue: {
          branchName: existing.name,
          reason,
          blockers: blockers.map((b) => ({ table: b.table, count: b.count })),
        },
      });

      blockedResult = { blocked: true, blockers, message };
      return;
    }

    // Re-check blockers safely around DELETE using a SAVEPOINT in case any concurrent child insert triggered FK protection.
    await tx.exec('SAVEPOINT phase_b_branch_delete');
    try {
      await tx.prepare(`DELETE FROM branches WHERE id = ? AND business_id = ?`).run(branchId, businessId);
      await tx.exec('RELEASE SAVEPOINT phase_b_branch_delete');
    } catch {
      await tx.exec('ROLLBACK TO SAVEPOINT phase_b_branch_delete');
      await tx.exec('RELEASE SAVEPOINT phase_b_branch_delete');
      const recheck = await inspectBranchDeletionBlockers(tx, businessId, branchId);
      const blockersList = recheck.blockers.length > 0
        ? recheck.blockers
        : [{ category: 'operations', table: 'branches', count: 1, label: 'concurrent dependent records' }];
      const summary = blockersList.slice(0, 6).map((b) => `${b.count} ${b.label}`).join(', ');
      const message = `Cannot permanently delete branch "${existing.name}": dependent records exist (${summary}). Archive the branch instead to retire it while preserving history.`;
      await recordAuditLog(tx, {
        businessId,
        branchId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'branch_delete_blocked',
        entityType: 'branch',
        entityId: branchId,
        newValue: {
          branchName: existing.name,
          reason,
          blockers: blockersList.map((b) => ({ table: b.table, count: b.count })),
        },
      });
      blockedResult = { blocked: true, blockers: blockersList, message };
      return;
    }

    // Store branchId: null on the deletion audit row so pre-existing branch FK stays valid while entity_id preserves exact deleted ID.
    await recordAuditLog(tx, {
      businessId,
      branchId: null,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'branch_permanently_deleted',
      entityType: 'branch',
      entityId: branchId,
      previousValue: {
        id: existing.id,
        name: existing.name,
        code: existing.code,
        status: existing.status,
      },
      newValue: {
        deletedBranchId: branchId,
        reason,
        deletedAt: nowIso(),
      },
    });
  });

  if (blockedResult) {
    return blockedResult;
  }

  return { blocked: false as const, deleted: true as const, branchId };
}
