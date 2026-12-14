import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import {
  assertDepartmentAccessOrAlert,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { isManagementRole } from '@/lib/auth/permissions';
import { getOrCreateOpenShift } from '@/lib/domain/shifts';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { searchParams } = new URL(req.url);
    const requestedDeptId = searchParams.get('departmentId') || session.departmentId;

    const db = await getDb();

    let department: Record<string, unknown> | undefined;
    if (requestedDeptId) {
      await assertDepartmentAccessOrAlert(session, requestedDeptId, 'staff workspace access');
      department = (await db
        .prepare(`SELECT * FROM departments WHERE id = ? AND business_id = ?`)
        .get(requestedDeptId, session.businessId)) as Record<string, unknown> | undefined;
    } else if (isManagementRole(session.role)) {
      department = (await db
        .prepare(`SELECT * FROM departments WHERE business_id = ? AND is_active = 1 ORDER BY created_at ASC LIMIT 1`)
        .get(session.businessId)) as Record<string, unknown> | undefined;
    }

    if (!department) {
      return NextResponse.json({ error: 'No assigned active department found for this account' }, { status: 404 });
    }

    const departmentId = String(department.id);
    const branchId = String(department.branch_id);

    const activeShift = await getOrCreateOpenShift(db, {
      businessId: session.businessId,
      branchId,
      departmentId,
      openedByUserId: session.userId,
    });

    const business = await db
      .prepare(`SELECT id, name, category, currency, tax_rate, service_charge_rate FROM businesses WHERE id = ?`)
      .get(session.businessId);

    const branch = await db
      .prepare(`SELECT id, name, code, closing_time, timezone FROM branches WHERE id = ?`)
      .get(branchId);

    const products = await db
      .prepare(
        `SELECT * FROM products WHERE business_id = ? AND department_id = ? AND is_active = 1 ORDER BY product_type ASC, name ASC`
      )
      .all(session.businessId, departmentId);

    const recipes = await db
      .prepare(
        `SELECT r.*, p.name AS ingredient_name, p.unit AS stock_unit, p.current_qty AS ingredient_qty
         FROM recipes r
         JOIN products p ON p.id = r.ingredient_product_id
         WHERE r.business_id = ? AND r.product_id IN (SELECT id FROM products WHERE department_id = ?)`
      )
      .all(session.businessId, departmentId);

    const tables = await db
      .prepare(`SELECT * FROM tables WHERE business_id = ? AND branch_id = ? ORDER BY table_number ASC`)
      .all(session.businessId, branchId);

    const departmentOrdersRaw = (await db
      .prepare(
        `SELECT dq.*, o.order_ref, o.order_type, o.customer_name, o.table_or_room_label, o.special_instructions,
                o.total_amount AS master_total, o.amount_paid, o.payment_status, o.created_at AS order_created_at
         FROM department_orders dq
         JOIN orders o ON o.id = dq.order_id
         WHERE dq.business_id = ? AND dq.department_id = ?
         ORDER BY dq.created_at DESC LIMIT 80`
      )
      .all(session.businessId, departmentId)) as Array<Record<string, unknown>>;

    const departmentOrders = await Promise.all(
      departmentOrdersRaw.map(async (dOrder) => {
        const items = await db
          .prepare(`SELECT * FROM order_items WHERE department_order_id = ?`)
          .all(String(dOrder.id));
        return { ...dOrder, items };
      })
    );

    const transactions = await db
      .prepare(
        `SELECT p.*, u.full_name AS recorded_by_name, o.order_ref, r.booking_ref
         FROM payments p
         LEFT JOIN users u ON u.id = p.recorded_by_user_id
         LEFT JOIN orders o ON o.id = p.order_id
         LEFT JOIN reservations r ON r.id = p.reservation_id
         WHERE p.business_id = ? AND p.department_id = ?
         ORDER BY p.created_at DESC LIMIT 60`
      )
      .all(session.businessId, departmentId);

    const closingReports = await db
      .prepare(
        `SELECT * FROM daily_closing_reports
         WHERE business_id = ? AND department_id = ?
         ORDER BY created_at DESC LIMIT 30`
      )
      .all(session.businessId, departmentId);

    const availableDepartments = isManagementRole(session.role)
      ? await db
          .prepare(`SELECT id, name, type, branch_id FROM departments WHERE business_id = ? AND is_active = 1`)
          .all(session.businessId)
      : [department];

    return NextResponse.json({
      session,
      business,
      branch,
      department,
      availableDepartments,
      activeShift,
      products,
      recipes,
      tables,
      departmentOrders,
      transactions,
      closingReports,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
