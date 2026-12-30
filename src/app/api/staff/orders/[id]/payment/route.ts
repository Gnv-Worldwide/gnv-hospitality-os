import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  assertSameBusinessOrAlert,
  isBranchAuthorized,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import {
  isCentralAccountingAuthority,
  isCompanyWideManagementRole,
  isManagementRole,
  PERMISSIONS,
} from '@/lib/auth/permissions';
import { processOrderPaymentOrRefund } from '@/lib/domain/orders';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { id } = await context.params;
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    const paymentType = (body.paymentType || 'payment') as 'payment' | 'refund';
    if (paymentType === 'refund') {
      requirePermission(session, PERMISSIONS.POS_REFUND_ISSUE);
    } else {
      requirePermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT);
    }

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'collect or process direct POS payments');
      const order = (await tx
        .prepare(`SELECT id, business_id, branch_id FROM orders WHERE id = ?`)
        .get(id)) as { id: string; business_id: string; branch_id: string } | undefined;
      if (!order) {
        return { status: 404 as const, body: { error: 'Order not found' } };
      }
      await assertSameBusinessOrAlert(session, order.business_id, 'order payment/refund');
      await assertBranchAccessOrAlert(session, String(order.branch_id), 'order payment/refund', {
        allowCentralAccounting: true,
        tx,
      });

      const canActCrossBranch =
        isCompanyWideManagementRole(session) || isCentralAccountingAuthority(session);

      const deptOrders = (await tx
        .prepare(
          `SELECT DISTINCT department_id
           FROM department_orders
           WHERE order_id = ? AND business_id = ?`
        )
        .all(id, session.businessId)) as Array<{ department_id: string }>;
      const orderDeptIds = new Set(deptOrders.map((d) => String(d.department_id)));

      const requestedDeptId = body.departmentId ? String(body.departmentId).trim() : '';
      const canCollectAcrossDeptsInBranch =
        canActCrossBranch ||
        ((session.role === 'branch_manager' ||
          session.role === 'delivery_manager' ||
          session.role === 'accountant' ||
          session.role === 'cashier' ||
          isManagementRole(session.role)) &&
          isBranchAuthorized(session, String(order.branch_id), { allowCentralAccounting: true }));

      let verifiedDeptId = '';
      if (session.departmentId && !canCollectAcrossDeptsInBranch) {
        if (requestedDeptId && requestedDeptId !== session.departmentId) {
          await assertDepartmentAccessOrAlert(session, requestedDeptId, 'forged order payment departmentId');
        }
        if (orderDeptIds.size > 0 && !orderDeptIds.has(session.departmentId)) {
          return {
            status: 403 as const,
            body: { error: 'You are not assigned to a department associated with this order.' },
          };
        }
        verifiedDeptId = session.departmentId;
      } else if (requestedDeptId) {
        const deptRow = (await tx
          .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
          .get(requestedDeptId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!deptRow || deptRow.branch_id !== String(order.branch_id)) {
          return {
            status: 403 as const,
            body: { error: 'Department does not belong to the order branch.' },
          };
        }
        if (orderDeptIds.size > 0 && !orderDeptIds.has(requestedDeptId)) {
          return {
            status: 403 as const,
            body: { error: 'Specified department is not associated with this order.' },
          };
        }
        verifiedDeptId = requestedDeptId;
      } else if (session.departmentId && (orderDeptIds.size === 0 || orderDeptIds.has(session.departmentId))) {
        verifiedDeptId = session.departmentId;
      } else if (deptOrders[0]?.department_id) {
        verifiedDeptId = String(deptOrders[0].department_id);
      } else {
        const fallbackDept = (await tx
          .prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? LIMIT 1`)
          .get(session.businessId, String(order.branch_id))) as { id: string } | undefined;
        verifiedDeptId = fallbackDept?.id || '';
      }

      if (!verifiedDeptId) {
        return { status: 400 as const, body: { error: 'Verified order department could not be resolved.' } };
      }

      const paid = await processOrderPaymentOrRefund(tx, {
        businessId: session.businessId,
        orderId: id,
        departmentId: verifiedDeptId,
        paymentMethod: body.paymentMethod || 'cash',
        paymentType,
        amount: Number(body.amount || 0),
        actorUserId: session.userId,
        actorName: session.fullName,
        notes: String(body.notes || ''),
        clientTxId: body.clientTxId ? String(body.clientTxId).trim() : null,
      });

      return { status: 201 as const, body: paid };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return handleApiError(err);
  }
}
