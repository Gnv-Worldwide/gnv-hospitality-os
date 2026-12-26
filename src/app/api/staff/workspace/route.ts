import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  buildSqlBranchFilter,
  getAuthorizedBranchIds,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { isManagementRole } from '@/lib/auth/permissions';
import { getOrCreateOpenShift } from '@/lib/domain/shifts';
import { getStaffNotificationPreferences, runDepartmentOrderEscalationSweep } from '@/lib/domain/order-workflow';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { searchParams } = new URL(req.url);
    const requestedDeptId = searchParams.get('departmentId') || session.departmentId;

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      let department: Record<string, unknown> | undefined;
      if (requestedDeptId) {
        await assertDepartmentAccessOrAlert(session, requestedDeptId, 'staff workspace access');
        department = (await tx
          .prepare(`SELECT * FROM departments WHERE id = ? AND business_id = ?`)
          .get(requestedDeptId, session.businessId)) as Record<string, unknown> | undefined;
        if (department) {
          await assertBranchAccessOrAlert(session, String(department.branch_id), 'staff workspace access', {
            allowCentralAccounting: true,
            tx,
          });
          const isDeptInactive =
            Number(department.is_active ?? 1) === 0 ||
            (department.status !== undefined && department.status !== null && String(department.status) !== 'active');
          if (isDeptInactive) {
            return {
              status: 409 as const,
              body: {
                error:
                  'Your assigned department is currently inactive or archived. Please contact your manager or CEO to receive an active department assignment.',
                code: 'DEPARTMENT_INACTIVE',
                requiresDepartmentAssignment: true,
                role: session.role,
                branchId: session.branchId,
                departmentId: String(department.id),
              },
            };
          }
        }
      } else if (isManagementRole(session.role)) {
        const targetBranchId = searchParams.get('branchId') || session.branchId || null;
        if (targetBranchId) {
          await assertBranchAccessOrAlert(session, targetBranchId, 'staff workspace access', { tx });
        }
        department = (await tx
          .prepare(
            `SELECT * FROM departments WHERE business_id = ? ${targetBranchId ? 'AND branch_id = ?' : ''} AND is_active = 1 ORDER BY created_at ASC LIMIT 1`
          )
          .get(...(targetBranchId ? [session.businessId, targetBranchId] : [session.businessId]))) as
          | Record<string, unknown>
          | undefined;
      }

      if (!department) {
        if (session.role === 'security') {
          const branchId = searchParams.get('branchId') || session.branchId;
          if (!branchId) {
            return { status: 404 as const, body: { error: 'No assigned branch found for this security account' } };
          }
          await assertBranchAccessOrAlert(session, branchId, 'security workspace access', { tx });
          const [secBusiness, secBranch] = await Promise.all([
            tx
              .prepare(
                `SELECT b.id, b.name, b.category, b.currency, b.tax_rate, b.service_charge_rate, bp.logo_url
                 FROM businesses b
                 LEFT JOIN business_profiles bp ON bp.business_id = b.id
                 WHERE b.id = ?`
              )
              .get(session.businessId),
            tx.prepare(`SELECT * FROM branches WHERE id = ? AND business_id = ?`).get(branchId, session.businessId),
          ]);
          return {
            status: 200 as const,
            body: {
              session,
              securityMode: true,
              business: secBusiness,
              branch: secBranch,
              department: null,
              availableDepartments: [],
              activeShift: null,
              products: [],
              recipes: [],
              tables: [],
              departmentOrders: [],
              transactions: [],
              closingReports: [],
              notificationPreferences: await getStaffNotificationPreferences(tx, session.userId),
            },
          };
        }
        return {
          status: 409 as const,
          body: {
            error:
              'No active department is assigned to your account. Please contact your manager or CEO to receive a department assignment.',
            code: 'NO_ASSIGNED_DEPARTMENT',
            requiresDepartmentAssignment: true,
            role: session.role,
            branchId: session.branchId,
          },
        };
      }

      const departmentId = String(department.id);
      const branchId = String(department.branch_id);

      const ordersLimit = Math.max(10, Math.min(100, Number(searchParams.get('ordersLimit') || 60)));
      const ordersOffset = Math.max(0, Number(searchParams.get('ordersOffset') || 0));

      await runDepartmentOrderEscalationSweep(tx, session.businessId).catch(() => 0);

      const [
        activeShift,
        business,
        branch,
        products,
        recipes,
        tables,
        departmentOrdersRaw,
        transactions,
        closingReports,
        availableDepartments,
        notificationPreferences,
      ] = await Promise.all([
        getOrCreateOpenShift(tx, {
          businessId: session.businessId,
          branchId,
          departmentId,
          openedByUserId: session.userId,
        }),
        tx
          .prepare(
            `SELECT b.id, b.name, b.category, b.currency, b.tax_rate, b.service_charge_rate, bp.logo_url
             FROM businesses b
             LEFT JOIN business_profiles bp ON bp.business_id = b.id
             WHERE b.id = ?`
          )
          .get(session.businessId),
        tx
          .prepare(`SELECT id, name, code, closing_time, timezone FROM branches WHERE id = ? AND business_id = ?`)
          .get(branchId, session.businessId),
        tx
          .prepare(
            `SELECT * FROM products WHERE business_id = ? AND department_id = ? AND is_active = 1 ORDER BY product_type ASC, name ASC`
          )
          .all(session.businessId, departmentId),
        tx
          .prepare(
            `SELECT r.*, p.name AS ingredient_name, p.unit AS stock_unit, p.current_qty AS ingredient_qty
             FROM recipes r
             JOIN products p ON p.id = r.ingredient_product_id
             WHERE r.business_id = ? AND r.product_id IN (SELECT id FROM products WHERE department_id = ?)`
          )
          .all(session.businessId, departmentId),
        tx
          .prepare(`SELECT * FROM tables WHERE business_id = ? AND branch_id = ? ORDER BY table_number ASC`)
          .all(session.businessId, branchId),
        tx
          .prepare(
            `SELECT dq.*, o.order_ref, o.order_type, o.customer_name, o.table_or_room_label, o.special_instructions,
                    o.delivery_address, o.delivery_instructions, o.total_amount AS master_total, o.amount_paid,
                    o.payment_status, o.payment_choice, o.created_at AS order_created_at,
                    del.id AS delivery_id, del.delivery_ref, del.status AS delivery_status, del.rider_id,
                    r.full_name AS rider_name
             FROM department_orders dq
             JOIN orders o ON o.id = dq.order_id
             LEFT JOIN deliveries del ON del.order_id = o.id
             LEFT JOIN riders r ON r.id = del.rider_id
             WHERE dq.business_id = ? AND dq.department_id = ?
             ORDER BY dq.created_at DESC LIMIT ? OFFSET ?`
          )
          .all(session.businessId, departmentId, ordersLimit, ordersOffset) as Promise<Array<Record<string, unknown>>>,
        tx
          .prepare(
            `SELECT p.*, u.full_name AS recorded_by_name, o.order_ref, r.booking_ref
             FROM payments p
             LEFT JOIN users u ON u.id = p.recorded_by_user_id
             LEFT JOIN orders o ON o.id = p.order_id
             LEFT JOIN reservations r ON r.id = p.reservation_id
             WHERE p.business_id = ? AND p.department_id = ?
             ORDER BY p.created_at DESC LIMIT 50`
          )
          .all(session.businessId, departmentId),
        tx
          .prepare(
            `SELECT * FROM daily_closing_reports
             WHERE business_id = ? AND department_id = ?
             ORDER BY created_at DESC LIMIT 25`
          )
          .all(session.businessId, departmentId),
        isManagementRole(session.role)
          ? (() => {
              const authScope = getAuthorizedBranchIds(session, { allowCentralAccounting: true });
              if (authScope === 'ALL') {
                return tx
                  .prepare(`SELECT id, name, type, branch_id, default_prep_minutes, response_sla_minutes FROM departments WHERE business_id = ? AND is_active = 1`)
                  .all(session.businessId);
              }
              const fAvail = buildSqlBranchFilter('branch_id', {
                allBranches: false,
                branchIds: Array.from(authScope),
              });
              return tx
                .prepare(`SELECT id, name, type, branch_id, default_prep_minutes, response_sla_minutes FROM departments WHERE business_id = ? ${fAvail.clause} AND is_active = 1`)
                .all(session.businessId, ...fAvail.args);
            })()
          : Promise.resolve([department]),
        getStaffNotificationPreferences(tx, session.userId),
      ]);

      const deptOrderIds = departmentOrdersRaw.map((d) => String(d.id));
      const itemsByDeptOrder = new Map<string, Array<Record<string, unknown>>>();
      if (deptOrderIds.length > 0) {
        const ph = deptOrderIds.map(() => '?').join(',');
        const allItems = (await tx
          .prepare(`SELECT * FROM order_items WHERE department_order_id IN (${ph})`)
          .all(...deptOrderIds)) as Array<Record<string, unknown>>;
        for (const it of allItems) {
          const key = String(it.department_order_id);
          const bucket = itemsByDeptOrder.get(key) ?? [];
          bucket.push(it);
          itemsByDeptOrder.set(key, bucket);
        }
      }

      const departmentOrders = departmentOrdersRaw.map((dOrder) => ({
        ...dOrder,
        items: itemsByDeptOrder.get(String(dOrder.id)) ?? [],
      }));

      return {
        status: 200 as const,
        body: {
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
          notificationPreferences,
        },
      };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
