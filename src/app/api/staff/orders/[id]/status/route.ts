import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  assertSameBusinessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { updateDepartmentOrderStatus } from '@/lib/domain/orders';
import { triggerAutoRiderDispatchWhenReady } from '@/lib/domain/order-workflow';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_ORDERS_MANAGE);

    const { id } = await context.params;
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const newStatus = body.status as
      | 'received'
      | 'accepted'
      | 'preparing'
      | 'ready'
      | 'out_for_delivery'
      | 'served'
      | 'completed'
      | 'cancelled';

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'update department order status');
      const existing = (await tx
        .prepare(`SELECT business_id, branch_id, department_id FROM department_orders WHERE id = ?`)
        .get(id)) as { business_id: string; branch_id: string; department_id: string } | undefined;

      if (!existing) {
        return { missing: true as const };
      }

      await assertSameBusinessOrAlert(session, existing.business_id, 'update department order status');
      await assertBranchAccessOrAlert(session, existing.branch_id, 'update department order status', { tx });
      await assertDepartmentAccessOrAlert(session, existing.department_id, 'update department order status');

      const updated = await updateDepartmentOrderStatus(tx, {
        businessId: session.businessId,
        departmentOrderId: id,
        newStatus,
        actorUserId: session.userId,
        actorName: session.fullName,
        reason: String(body.reason || ''),
      });
      return { missing: false as const, updated };
    });

    if (result.missing) {
      return NextResponse.json({ error: 'Department order not found' }, { status: 404 });
    }

    if (result.updated.masterStatus === 'ready') {
      await withTenantTransaction(session.businessId, (tx) =>
        triggerAutoRiderDispatchWhenReady(tx, result.updated.orderId, session.businessId)
      ).catch(() => null);
    }

    return NextResponse.json(result.updated);
  } catch (err) {
    return handleApiError(err);
  }
}
