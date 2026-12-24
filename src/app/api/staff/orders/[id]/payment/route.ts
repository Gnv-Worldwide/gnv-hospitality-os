import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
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
import { handleApiError } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { id } = await context.params;
    const body = await req.json();

    const paymentType = (body.paymentType || 'payment') as 'payment' | 'refund';
    if (paymentType === 'refund') {
      requirePermission(session, PERMISSIONS.POS_REFUND_ISSUE);
    } else {
      requirePermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT);
    }

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const order = (await db
      .prepare(`SELECT id, business_id, branch_id FROM orders WHERE id = ?`)
      .get(id)) as { id: string; business_id: string; branch_id: string } | undefined;
    if (!order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }
    await assertSameBusinessOrAlert(session, order.business_id, 'order payment/refund');
    await assertBranchAccessOrAlert(session, String(order.branch_id), 'order payment/refund', {
      allowCentralAccounting: true,
      tx: db,
    });

    const canActCrossBranch =
      isCompanyWideManagementRole(session) || isCentralAccountingAuthority(session);

    const deptOrders = (await db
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
      // Department-scoped staff cannot swap body.departmentId to bypass authorization
      if (requestedDeptId && requestedDeptId !== session.departmentId) {
        await assertDepartmentAccessOrAlert(session, requestedDeptId, 'forged order payment departmentId');
      }
      if (orderDeptIds.size > 0 && !orderDeptIds.has(session.departmentId)) {
        return NextResponse.json(
          { error: 'You are not assigned to a department associated with this order.' },
          { status: 403 }
        );
      }
      verifiedDeptId = session.departmentId;
    } else if (requestedDeptId) {
      const deptRow = (await db
        .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
        .get(requestedDeptId, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!deptRow || deptRow.branch_id !== String(order.branch_id)) {
        return NextResponse.json(
          { error: 'Department does not belong to the order branch.' },
          { status: 403 }
        );
      }
      if (orderDeptIds.size > 0 && !orderDeptIds.has(requestedDeptId)) {
        return NextResponse.json(
          { error: 'Specified department is not associated with this order.' },
          { status: 403 }
        );
      }
      verifiedDeptId = requestedDeptId;
    } else if (session.departmentId && (orderDeptIds.size === 0 || orderDeptIds.has(session.departmentId))) {
      verifiedDeptId = session.departmentId;
    } else if (deptOrders[0]?.department_id) {
      verifiedDeptId = String(deptOrders[0].department_id);
    } else {
      const fallbackDept = (await db
        .prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? LIMIT 1`)
        .get(session.businessId, String(order.branch_id))) as { id: string } | undefined;
      verifiedDeptId = fallbackDept?.id || '';
    }

    if (!verifiedDeptId) {
      return NextResponse.json({ error: 'Verified order department could not be resolved.' }, { status: 400 });
    }

    const result = await withTenantTransaction(session.businessId, (tx) =>
      processOrderPaymentOrRefund(tx, {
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
      })
    );

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
