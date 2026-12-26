import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  buildSqlBranchFilter,
  hasPermission,
  requireManagementSession,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { computeExecutiveMetrics } from '@/lib/domain/accounting';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;

    const canViewExecutive = hasPermission(session, PERMISSIONS.REPORTS_EXECUTIVE);
    const canViewLossPrevention = hasPermission(session, PERMISSIONS.LOSS_PREVENTION_MANAGE);
    const canViewOrders = canViewExecutive || hasPermission(session, PERMISSIONS.POS_ORDERS_VIEW);
    const canViewRooms = canViewExecutive || hasPermission(session, PERMISSIONS.ROOMS_VIEW);

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view executive overview', { tx });
      const fPlain = buildSqlBranchFilter('branch_id', scope);
      const fD = buildSqlBranchFilter('d.branch_id', scope);
      const fP = buildSqlBranchFilter('p.branch_id', scope);
      const fLpa = buildSqlBranchFilter('lpa.branch_id', scope);
      const fR = buildSqlBranchFilter('r.branch_id', scope);
      const fO = buildSqlBranchFilter('o.branch_id', scope);
      const fSm = buildSqlBranchFilter('sm.branch_id', scope);
      const fAr = buildSqlBranchFilter('ar.branch_id', scope);
      const fB = buildSqlBranchFilter('id', scope);

      const [
        business,
        branches,
        departments,
        metrics,
        lowStockProducts,
        openAlerts,
        recentReports,
        recentOrders,
        recentBookings,
        unusualAdjustments,
        pendingApprovalsRow,
      ] = await Promise.all([
        tx
          .prepare(
            `SELECT b.*, bp.logo_url, bp.description, bp.phone, bp.email, bp.website, bp.operating_hours, bp.services_json
             FROM businesses b
             LEFT JOIN business_profiles bp ON bp.business_id = b.id
             WHERE b.id = ?`
          )
          .get(session.businessId),
        tx
          .prepare(`SELECT * FROM branches WHERE business_id = ? ${fB.clause} ORDER BY is_primary DESC, name ASC`)
          .all(session.businessId, ...fB.args),
        tx
          .prepare(
            `SELECT d.*, b.name AS branch_name, u.full_name AS custodian_name
             FROM departments d
             JOIN branches b ON b.id = d.branch_id
             LEFT JOIN users u ON u.id = d.custodian_user_id
             WHERE d.business_id = ? ${fD.clause}
             ORDER BY d.is_active DESC, d.name ASC`
          )
          .all(session.businessId, ...fD.args),
        computeExecutiveMetrics(tx, session.businessId, scope),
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
            `SELECT r.*, d.name AS department_name, b.name AS branch_name
             FROM daily_closing_reports r
             JOIN departments d ON d.id = r.department_id
             JOIN branches b ON b.id = r.branch_id
             WHERE r.business_id = ? ${fR.clause}
             ORDER BY r.created_at DESC LIMIT 20`
          )
          .all(session.businessId, ...fR.args),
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
            `SELECT sm.*, p.name AS product_name, u.full_name AS performed_by_name
             FROM stock_movements sm
             JOIN products p ON p.id = sm.product_id
             LEFT JOIN users u ON u.id = sm.performed_by_user_id
             WHERE sm.business_id = ? ${fSm.clause} AND sm.movement_type IN ('adjusted', 'damaged', 'expired', 'wastage')
             ORDER BY sm.created_at DESC LIMIT 20`
          )
          .all(session.businessId, ...fSm.args),
        tx
          .prepare(
            `SELECT COUNT(*) AS cnt FROM approval_requests ar
             WHERE ar.business_id = ? ${fAr.clause} AND ar.status = 'pending'`
          )
          .get(session.businessId, ...fAr.args) as Promise<{ cnt: number }>,
      ]);

      void fPlain;

      const pendingApprovalsCount = pendingApprovalsRow.cnt;

      return {
        business,
        branches,
        departments,
        metrics: canViewExecutive ? metrics : null,
        lowStockProducts:
          canViewExecutive || hasPermission(session, PERMISSIONS.INVENTORY_VIEW) ? lowStockProducts : [],
        openAlerts: canViewLossPrevention ? openAlerts : [],
        recentReports: canViewExecutive || hasPermission(session, PERMISSIONS.REPORTS_DEPARTMENT) ? recentReports : [],
        recentOrders: canViewOrders ? recentOrders : [],
        recentBookings: canViewRooms ? recentBookings : [],
        unusualAdjustments:
          canViewExecutive || hasPermission(session, PERMISSIONS.INVENTORY_VIEW) ? unusualAdjustments : [],
        pendingApprovalsCount,
        permissions: {
          canViewExecutive,
          canViewLossPrevention,
          canViewOrders,
          canViewRooms,
        },
      };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}
