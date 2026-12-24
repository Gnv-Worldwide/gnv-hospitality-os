import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertSameBusinessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { updateDepartmentOrderStatus } from '@/lib/domain/orders';
import { triggerAutoRiderDispatchWhenReady } from '@/lib/domain/order-workflow';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_ORDERS_MANAGE);

    const { id } = await context.params;
    const body = await req.json();
    const newStatus = body.status as
      | 'received'
      | 'accepted'
      | 'preparing'
      | 'ready'
      | 'out_for_delivery'
      | 'served'
      | 'completed'
      | 'cancelled';

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const existing = (await db
      .prepare(`SELECT business_id, branch_id, department_id FROM department_orders WHERE id = ?`)
      .get(id)) as { business_id: string; branch_id: string; department_id: string } | undefined;

    if (!existing) {
      return NextResponse.json({ error: 'Department order not found' }, { status: 404 });
    }

    await assertSameBusinessOrAlert(session, existing.business_id, 'update department order status');
    await assertBranchAccessOrAlert(session, existing.branch_id, 'update department order status', { tx: db });
    await assertDepartmentAccessOrAlert(session, existing.department_id, 'update department order status');

    const result = await withTransaction((tx) =>
      updateDepartmentOrderStatus(tx, {
        businessId: session.businessId,
        departmentOrderId: id,
        newStatus,
        actorUserId: session.userId,
        actorName: session.fullName,
        reason: String(body.reason || ''),
      })
    );

    if (result.masterStatus === 'ready') {
      await triggerAutoRiderDispatchWhenReady(db, result.orderId, session.businessId).catch(() => null);
    }

    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
