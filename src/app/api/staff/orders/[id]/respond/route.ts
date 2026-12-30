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
import { respondToDepartmentOrder } from '@/lib/domain/order-workflow';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_ORDERS_MANAGE);

    const { id } = await context.params;
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    const action = String(body.action || '') as 'accept' | 'reject' | 'request_more_time';
    if (!['accept', 'reject', 'request_more_time'].includes(action)) {
      return NextResponse.json(
        { error: 'action must be one of accept, reject, request_more_time' },
        { status: 400 }
      );
    }

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'respond to department order');

      const deptOrder = (await tx
        .prepare(`SELECT business_id, branch_id, department_id FROM department_orders WHERE id = ?`)
        .get(id)) as { business_id: string; branch_id: string; department_id: string } | undefined;

      if (!deptOrder) {
        return { status: 404 as const, body: { error: 'Department order not found' } };
      }

      await assertSameBusinessOrAlert(session, deptOrder.business_id, 'department order response');
      await assertBranchAccessOrAlert(session, deptOrder.branch_id, 'department order response', { tx });
      await assertDepartmentAccessOrAlert(session, deptOrder.department_id, 'order acceptance/rejection');

      const result = await respondToDepartmentOrder(tx, {
        departmentOrderId: id,
        businessId: session.businessId,
        action,
        estimatedPrepMinutes:
          body.estimatedPrepMinutes !== undefined ? Number(body.estimatedPrepMinutes) : undefined,
        reason: body.reason ? String(body.reason) : undefined,
        actorUserId: session.userId,
        actorName: session.fullName,
      });

      return { status: 200 as const, body: { ok: true, ...result } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
