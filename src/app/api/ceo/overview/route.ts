import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  buildSqlBranchFilter,
  requireCeoSession,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { applyPermissionOverrides, parsePermissionOverrides } from '@/lib/auth/permissions';
import { computeExecutiveMetrics } from '@/lib/domain/accounting';
import { listBranchesWithSummary } from '@/lib/domain/branches';
import { listDamagedGoodsReports } from '@/lib/domain/damaged-goods';
import {
  getBusinessSubscriptionSummary,
  getBusinessWorkforceSummary,
} from '@/lib/saas/subscriptions';
import { handleApiError, safeJsonParse } from '@/lib/utils/format';

/**
 * CEO-exclusive Command Portal overview endpoint.
 * Strictly requires verified Business Owner / CEO authority (`portal_type='ceo'`,
 * `role='ceo'`, and `businesses.owner_user_id` match).
 * Consolidates metrics, workforce, damaged goods, and approval queues in one query wave
 * to eliminate multi-request Supavisor pool pressure.
 */
export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const session = await requireCeoSession(rawSession, db);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId')?.trim() || null;

    const overviewPayload = await withTenantTransaction(
      session.businessId,
      async (tx) => {
        const scope = await resolveScopedBranchFilter(session, branchId, 'view executive overview', { tx });
        const fP = buildSqlBranchFilter('p.branch_id', scope);
        const fLpa = buildSqlBranchFilter('lpa.branch_id', scope);
        const fO = buildSqlBranchFilter('o.branch_id', scope);
        const fR = buildSqlBranchFilter('r.branch_id', scope);
        const fE = buildSqlBranchFilter('e.branch_id', scope);

        const businessRaw = (await tx
          .prepare(
            `SELECT b.*, bp.logo_url, bp.cover_url, bp.brand_primary_color, bp.brand_accent_color,
                    u.email AS owner_email, u.full_name AS owner_name,
                    cbp.date_of_birth AS owner_date_of_birth,
                    COALESCE(cbp.birthday_greetings_enabled, 1) AS owner_birthday_greetings_enabled
             FROM businesses b
             LEFT JOIN business_profiles bp ON bp.business_id = b.id
             LEFT JOIN users u ON u.id = b.owner_user_id
             LEFT JOIN ceo_birthday_profiles cbp ON cbp.business_id = b.id AND cbp.user_id = b.owner_user_id
             WHERE b.id = ?`
          )
          .get(session.businessId)) as Record<string, unknown> | undefined;
      const ownerDobConfigured = Boolean(String(businessRaw?.owner_date_of_birth || '').trim());
      const ownerBirthdayGreetingsEnabled = Number(businessRaw?.owner_birthday_greetings_enabled ?? 1) === 1;
      const business = businessRaw ? { ...businessRaw } : undefined;
      if (business) {
        delete business.owner_date_of_birth;
      }

      const [
        workforceSummary,
        subscriptionSummary,
        branchesData,
        departmentsRaw,
        deptStaffRows,
        metrics,
        openAlerts,
        lowStockProducts,
        recentOrders,
        recentBookings,
        expenses,
        employeesRaw,
        damagedGoods,
        pendingApprovalsRow,
        pendingMaintenanceRow,
        pendingLeaveRequests,
        pendingPurchaseRequests,
        draftPayrollRuns,
        recentAuditLogs,
        workforceActivity,
        workforceNotifications,
        pendingTransfer,
      ] = await Promise.all([
        getBusinessWorkforceSummary(tx, session.businessId),
        getBusinessSubscriptionSummary(tx, session.businessId),
        listBranchesWithSummary(tx, session),
        tx
          .prepare(
            `SELECT d.*, br.name AS branch_name
             FROM departments d
             JOIN branches br ON br.id = d.branch_id
             WHERE d.business_id = ?
             ORDER BY br.name ASC, d.name ASC`
          )
          .all(session.businessId) as Promise<Array<Record<string, unknown>>>,
        tx
          .prepare(
            `SELECT e.department_id, COUNT(*) AS cnt
             FROM employees e
             JOIN businesses bx ON bx.id = e.business_id
             LEFT JOIN users ux ON ux.id = e.user_id
             WHERE e.business_id = ? AND e.status = 'active' AND e.department_id IS NOT NULL
               AND NOT (bx.owner_user_id IS NOT NULL AND e.user_id = bx.owner_user_id AND e.role = 'ceo' AND COALESCE(ux.portal_type, '') = 'ceo')
             GROUP BY e.department_id`
          )
          .all(session.businessId) as Promise<Array<{ department_id: string; cnt: number }>>,
        computeExecutiveMetrics(tx, session.businessId, scope),
        tx
          .prepare(
            `SELECT lpa.*, u.full_name AS employee_name, d.name AS department_name
             FROM loss_prevention_alerts lpa
             LEFT JOIN users u ON u.id = lpa.employee_user_id
             LEFT JOIN departments d ON d.id = lpa.department_id
             WHERE lpa.business_id = ? ${fLpa.clause} AND lpa.investigation_status IN ('open', 'investigating')
             ORDER BY lpa.created_at DESC LIMIT 20`
          )
          .all(session.businessId, ...fLpa.args),
        tx
          .prepare(
            `SELECT p.id, p.name, p.sku, p.current_qty, p.min_stock_level, p.unit, d.name AS department_name
             FROM products p
             JOIN departments d ON d.id = p.department_id
             WHERE p.business_id = ? ${fP.clause} AND p.is_active = 1 AND p.current_qty <= p.min_stock_level
             ORDER BY p.current_qty ASC LIMIT 20`
          )
          .all(session.businessId, ...fP.args),
        tx
          .prepare(
            `SELECT o.*, br.name AS branch_name FROM orders o
             JOIN branches br ON br.id = o.branch_id
             WHERE o.business_id = ? ${fO.clause} ORDER BY o.created_at DESC LIMIT 25`
          )
          .all(session.businessId, ...fO.args),
        tx
          .prepare(
            `SELECT r.*, rm.room_number, br.name AS branch_name
             FROM reservations r
             JOIN rooms rm ON rm.id = r.room_id
             JOIN branches br ON br.id = r.branch_id
             WHERE r.business_id = ? ${fR.clause} ORDER BY r.created_at DESC LIMIT 25`
          )
          .all(session.businessId, ...fR.args),
        tx
          .prepare(
            `SELECT e.*, b.name AS branch_name, d.name AS department_name, u.full_name AS recorded_by_name
             FROM expenses e
             JOIN branches b ON b.id = e.branch_id
             LEFT JOIN departments d ON d.id = e.department_id
             LEFT JOIN users u ON u.id = e.recorded_by_user_id
             WHERE e.business_id = ? ${fE.clause}
             ORDER BY e.expense_date DESC, e.created_at DESC LIMIT 100`
          )
          .all(session.businessId, ...fE.args) as Promise<Array<Record<string, unknown>>>,
        tx
          .prepare(
            `SELECT e.*, u.email, u.phone, u.full_name, u.portal_type, u.is_active AS user_active,
                    u.must_change_password, u.password_changed_at,
                    cu.full_name AS created_by_name, cu.email AS created_by_email,
                    b.name AS branch_name, b.code AS branch_code, b.status AS branch_status,
                    d.name AS department_name, d.type AS department_type
             FROM employees e
             JOIN users u ON u.id = e.user_id
             LEFT JOIN users cu ON cu.id = e.created_by_user_id
             JOIN branches b ON b.id = e.branch_id
             LEFT JOIN departments d ON d.id = e.department_id
             WHERE e.business_id = ?
             ORDER BY e.hired_at DESC`
          )
          .all(session.businessId) as Promise<Array<Record<string, unknown>>>,
        listDamagedGoodsReports(tx, {
          businessId: session.businessId,
          branchId: branchId || undefined,
          limit: 60,
        }),
        tx
          .prepare(`SELECT COUNT(*) AS cnt FROM approval_requests WHERE business_id = ? AND status = 'pending'`)
          .get(session.businessId) as Promise<{ cnt: number } | undefined>,
        tx
          .prepare(
            `SELECT COUNT(*) AS total_pending,
                    SUM(CASE WHEN COALESCE(urgency, priority) = 'critical' THEN 1 ELSE 0 END) AS critical_pending
             FROM maintenance_requests
             WHERE business_id = ?
               AND approval_status IN ('pending_ceo_approval', 'info_requested', 'budget_revision_requested')`
          )
          .get(session.businessId) as Promise<{ total_pending: number; critical_pending: number } | undefined>,
        tx
          .prepare(
            `SELECT lr.*, u.full_name AS employee_name, e.role AS employee_role, br.name AS branch_name
             FROM employee_leave_requests lr
             JOIN employees e ON e.id = lr.employee_id
             JOIN users u ON u.id = lr.user_id
             JOIN branches br ON br.id = e.branch_id
             WHERE lr.business_id = ? AND lr.status = 'pending'
             ORDER BY lr.created_at DESC LIMIT 30`
          )
          .all(session.businessId),
        tx
          .prepare(
            `SELECT pr.*, br.name AS branch_name, u.full_name AS requested_by_name
             FROM purchase_requests pr
             JOIN branches br ON br.id = pr.branch_id
             LEFT JOIN users u ON u.id = pr.requested_by_user_id
             WHERE pr.business_id = ? AND pr.status = 'pending'
             ORDER BY pr.created_at DESC LIMIT 30`
          )
          .all(session.businessId),
        tx
          .prepare(
            `SELECT pr.*, br.name AS branch_name
             FROM payroll_runs pr
             LEFT JOIN branches br ON br.id = pr.branch_id
             WHERE pr.business_id = ? AND pr.status = 'draft'
             ORDER BY pr.created_at DESC LIMIT 20`
          )
          .all(session.businessId),
        tx
          .prepare(`SELECT * FROM audit_logs WHERE business_id = ? ORDER BY created_at DESC LIMIT 25`)
          .all(session.businessId),
        tx
          .prepare(
            `SELECT a.*, br.name AS branch_name
             FROM audit_logs a
             LEFT JOIN branches br ON br.id = a.branch_id
             WHERE a.business_id = ?
               AND (a.entity_type IN ('employee', 'employee_invitation', 'ownership_transfer', 'user')
                    OR a.action LIKE 'employee_%'
                    OR a.action LIKE 'password_%')
             ORDER BY a.created_at DESC
             LIMIT 30`
          )
          .all(session.businessId),
        tx
          .prepare(
            `SELECT id, category, title, message, link_url, is_read, created_at
             FROM notifications
             WHERE business_id = ? AND recipient_user_id = ? AND category = 'workforce'
             ORDER BY created_at DESC
             LIMIT 20`
          )
          .all(session.businessId, session.userId),
        tx
          .prepare(
            `SELECT ot.id, ot.from_user_id, ot.to_user_id, ot.to_employee_id, ot.status, ot.reason,
                    ot.expires_at, ot.created_at, u.full_name AS target_name, u.email AS target_email
             FROM ownership_transfers ot
             JOIN users u ON u.id = ot.to_user_id
             WHERE ot.business_id = ? AND ot.status = 'pending_acceptance'
             ORDER BY ot.created_at DESC LIMIT 1`
          )
          .get(session.businessId),
      ]);

      const deptStaffMap = new Map(deptStaffRows.map((r) => [String(r.department_id), Number(r.cnt || 0)]));
      const departments = departmentsRaw.map((d) => ({
        ...d,
        staff_count: deptStaffMap.get(String(d.id)) || 0,
      }));

      const employees = employeesRaw.map((e) => {
        const overrides = parsePermissionOverrides(e.permission_overrides_json);
        const basePerms = safeJsonParse<string[]>(e.permissions_json, []);
        return {
          ...e,
          permissions: basePerms,
          permissionOverrides: overrides,
          effectivePermissions:
            String(e.portal_type) === 'ceo' && String(e.role) === 'ceo'
              ? basePerms
              : applyPermissionOverrides(basePerms, overrides),
          delegatedBranchIds: safeJsonParse<string[]>(e.delegated_branches_json, []),
          mustChangePassword: Number(e.must_change_password ?? 0) === 1,
          passwordChangedAt: e.password_changed_at || null,
          activatedAt: e.activated_at || null,
          createdByUserId: e.created_by_user_id || null,
          createdByName: e.created_by_name || null,
          createdByEmail: e.created_by_email || null,
        };
      });

      const pendingExpensesCount = expenses.filter((e) => String(e.status || '') === 'pending_approval').length;

      return {
        business,
        ownerProfileNeedsDob: !ownerDobConfigured,
        ownerDobConfigured,
        ownerBirthdayGreetingsEnabled,
        workforceSummary,
        subscriptionSummary,
        branches: branchesData.branches,
        branchOverview: branchesData.overview,
        departments,
        metrics,
        alerts: openAlerts.slice(0, 15),
        openAlerts,
        lowStockProducts,
        recentOrders,
        recentBookings,
        expenses,
        employees,
        damagedGoods,
        pendingApprovalsCount: Number(pendingApprovalsRow?.cnt || 0),
        pendingMaintenanceCount: Number(pendingMaintenanceRow?.total_pending || 0),
        criticalMaintenanceCount: Number(pendingMaintenanceRow?.critical_pending || 0),
        pendingLeaveRequests,
        pendingPurchaseRequests,
        draftPayrollRuns,
        pendingExpensesCount,
        pendingDamagedGoodsCount: damagedGoods.summary.totalPending,
        recentAuditLogs,
        workforceActivity,
        workforceNotifications,
        pendingOwnershipTransfer: pendingTransfer || null,
      };
    },
    { userId: session.userId }
  );

    return NextResponse.json(overviewPayload);
  } catch (err) {
    return handleApiError(err);
  }
}
