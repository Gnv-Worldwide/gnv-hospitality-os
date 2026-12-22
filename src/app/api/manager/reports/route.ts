import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { computeExecutiveMetrics } from '@/lib/domain/accounting';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);

    const branchId = searchParams.get('branchId') || null;
    const departmentId = searchParams.get('departmentId') || null;
    const employeeUserId = searchParams.get('employeeUserId') || null;
    const dateFrom = searchParams.get('dateFrom') || null;
    const dateTo = searchParams.get('dateTo') || null;

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    const conditions: string[] = ['r.business_id = ?'];
    const args: Array<string> = [session.businessId];
    if (branchId) {
      conditions.push('r.branch_id = ?');
      args.push(branchId);
    }
    if (departmentId) {
      conditions.push('r.department_id = ?');
      args.push(departmentId);
    }
    if (employeeUserId) {
      conditions.push('r.closed_by_user_id = ?');
      args.push(employeeUserId);
    }
    if (dateFrom) {
      conditions.push('r.business_date >= ?');
      args.push(dateFrom);
    }
    if (dateTo) {
      conditions.push('r.business_date <= ?');
      args.push(dateTo);
    }

    const closingReports = await db
      .prepare(
        `SELECT r.*, d.name AS department_name, b.name AS branch_name
         FROM daily_closing_reports r
         JOIN departments d ON d.id = r.department_id
         JOIN branches b ON b.id = r.branch_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY r.closed_at DESC LIMIT 200`
      )
      .all(...args);

    const inventoryReport = await db
      .prepare(
        `SELECT p.id, p.name, p.sku, p.unit, p.purchase_price, p.selling_price, p.opening_qty, p.current_qty, p.min_stock_level,
                (p.current_qty * p.purchase_price) AS stock_cost_value,
                d.name AS department_name, b.name AS branch_name
         FROM products p
         JOIN departments d ON d.id = p.department_id
         JOIN branches b ON b.id = p.branch_id
         WHERE p.business_id = ? AND p.is_active = 1 ${branchId ? 'AND p.branch_id = ?' : ''} ${departmentId ? 'AND p.department_id = ?' : ''}
         ORDER BY d.name ASC, p.name ASC`
      )
      .all(...[session.businessId, ...(branchId ? [branchId] : []), ...(departmentId ? [departmentId] : [])]);

    const stockVarianceReport = await db
      .prepare(
        `SELECT sm.*, p.name AS product_name, p.unit, d.name AS department_name, u.full_name AS performed_by_name
         FROM stock_movements sm
         JOIN products p ON p.id = sm.product_id
         JOIN departments d ON d.id = sm.department_id
         LEFT JOIN users u ON u.id = sm.performed_by_user_id
         WHERE sm.business_id = ? AND sm.movement_type IN ('physical_count', 'damaged', 'expired', 'wastage', 'adjusted')
           ${branchId ? 'AND sm.branch_id = ?' : ''} ${departmentId ? 'AND sm.department_id = ?' : ''}
         ORDER BY sm.created_at DESC LIMIT 200`
      )
      .all(...[session.businessId, ...(branchId ? [branchId] : []), ...(departmentId ? [departmentId] : [])]);

    const metrics = await computeExecutiveMetrics(db, session.businessId, branchId);

    const roomBookingsReport = await db
      .prepare(
        `SELECT res.*, rm.room_number, rc.name AS room_category, b.name AS branch_name
         FROM reservations res
         JOIN rooms rm ON rm.id = res.room_id
         JOIN room_categories rc ON rc.id = rm.category_id
         JOIN branches b ON b.id = res.branch_id
         WHERE res.business_id = ? ${branchId ? 'AND res.branch_id = ?' : ''}
         ORDER BY res.created_at DESC LIMIT 200`
      )
      .all(...[session.businessId, ...(branchId ? [branchId] : [])]);

    return NextResponse.json({
      closingReports,
      inventoryReport,
      stockVarianceReport,
      roomBookingsReport,
      metrics,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.SHIFT_REOPEN_OVERRIDE);

    const body = await req.json();
    const reportId = String(body.reportId || '');
    const reason = String(body.reason || '').trim();
    if (!reportId || !reason) {
      return NextResponse.json({ error: 'Report ID and management audit reason are required' }, { status: 400 });
    }

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const rpt = (await db
      .prepare(`SELECT * FROM daily_closing_reports WHERE id = ? AND business_id = ?`)
      .get(reportId, session.businessId)) as Record<string, unknown> | undefined;
    if (!rpt) {
      return NextResponse.json({ error: 'Closing report not found' }, { status: 404 });
    }

    await withTransaction(async (tx) => {
      await tx
        .prepare(
          `UPDATE daily_closing_reports SET is_locked = 0, reopened_by_user_id = ?, reopen_reason = ? WHERE id = ?`
        )
        .run(session.userId, reason, reportId);

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: String(rpt.branch_id),
        departmentId: String(rpt.department_id),
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'closing_report_unlocked_by_management',
        entityType: 'daily_closing_report',
        entityId: reportId,
        previousValue: { isLocked: true },
        newValue: { isLocked: false, reason },
      });
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
