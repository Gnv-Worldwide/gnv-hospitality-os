import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireManagementSession, requireSession } from '@/lib/auth/session';
import { computeExecutiveMetrics } from '@/lib/domain/accounting';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;

    const db = await getDb();
    const baseArgs = branchId ? [session.businessId, branchId] : [session.businessId];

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
      db
        .prepare(
          `SELECT b.*, bp.logo_url, bp.description, bp.phone, bp.email, bp.website, bp.operating_hours, bp.services_json
           FROM businesses b
           LEFT JOIN business_profiles bp ON bp.business_id = b.id
           WHERE b.id = ?`
        )
        .get(session.businessId),
      db
        .prepare(`SELECT * FROM branches WHERE business_id = ? ORDER BY is_primary DESC, name ASC`)
        .all(session.businessId),
      db
        .prepare(
          `SELECT d.*, b.name AS branch_name, u.full_name AS custodian_name
           FROM departments d
           JOIN branches b ON b.id = d.branch_id
           LEFT JOIN users u ON u.id = d.custodian_user_id
           WHERE d.business_id = ? ${branchId ? 'AND d.branch_id = ?' : ''}
           ORDER BY d.is_active DESC, d.name ASC`
        )
        .all(...baseArgs),
      computeExecutiveMetrics(db, session.businessId, branchId),
      db
        .prepare(
          `SELECT p.id, p.name, p.sku, p.current_qty, p.min_stock_level, p.unit, d.name AS department_name
           FROM products p
           JOIN departments d ON d.id = p.department_id
           WHERE p.business_id = ? ${branchId ? 'AND p.branch_id = ?' : ''} AND p.is_active = 1 AND p.current_qty <= p.min_stock_level
           ORDER BY p.current_qty ASC LIMIT 20`
        )
        .all(...baseArgs),
      db
        .prepare(
          `SELECT lpa.*, u.full_name AS employee_name, d.name AS department_name
           FROM loss_prevention_alerts lpa
           LEFT JOIN users u ON u.id = lpa.employee_user_id
           LEFT JOIN departments d ON d.id = lpa.department_id
           WHERE lpa.business_id = ? ${branchId ? 'AND lpa.branch_id = ?' : ''} AND lpa.investigation_status IN ('open', 'investigating')
           ORDER BY lpa.created_at DESC LIMIT 20`
        )
        .all(...baseArgs),
      db
        .prepare(
          `SELECT r.*, d.name AS department_name, b.name AS branch_name
           FROM daily_closing_reports r
           JOIN departments d ON d.id = r.department_id
           JOIN branches b ON b.id = r.branch_id
           WHERE r.business_id = ? ${branchId ? 'AND r.branch_id = ?' : ''}
           ORDER BY r.created_at DESC LIMIT 20`
        )
        .all(...baseArgs),
      db
        .prepare(
          `SELECT o.*, br.name AS branch_name FROM orders o
           JOIN branches br ON br.id = o.branch_id
           WHERE o.business_id = ? ${branchId ? 'AND o.branch_id = ?' : ''} ORDER BY o.created_at DESC LIMIT 25`
        )
        .all(...baseArgs),
      db
        .prepare(
          `SELECT r.*, rm.room_number, br.name AS branch_name
           FROM reservations r
           JOIN rooms rm ON rm.id = r.room_id
           JOIN branches br ON br.id = r.branch_id
           WHERE r.business_id = ? ${branchId ? 'AND r.branch_id = ?' : ''} ORDER BY r.created_at DESC LIMIT 25`
        )
        .all(...baseArgs),
      db
        .prepare(
          `SELECT sm.*, p.name AS product_name, u.full_name AS performed_by_name
           FROM stock_movements sm
           JOIN products p ON p.id = sm.product_id
           LEFT JOIN users u ON u.id = sm.performed_by_user_id
           WHERE sm.business_id = ? ${branchId ? 'AND sm.branch_id = ?' : ''} AND sm.movement_type IN ('adjusted', 'damaged', 'expired', 'wastage')
           ORDER BY sm.created_at DESC LIMIT 20`
        )
        .all(...baseArgs),
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM approval_requests
           WHERE business_id = ? ${branchId ? 'AND branch_id = ?' : ''} AND status = 'pending'`
        )
        .get(...baseArgs) as Promise<{ cnt: number }>,
    ]);

    const pendingApprovalsCount = pendingApprovalsRow.cnt;

    return NextResponse.json({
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
      pendingApprovalsCount,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
