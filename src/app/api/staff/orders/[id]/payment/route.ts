import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
  assertSameBusinessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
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
    const order = (await db.prepare(`SELECT business_id FROM orders WHERE id = ?`).get(id)) as
      | { business_id: string }
      | undefined;
    if (!order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }
    await assertSameBusinessOrAlert(session, order.business_id, 'order payment/refund');

    const departmentId = String(body.departmentId || session.departmentId || '');
    const result = await withTransaction((tx) =>
      processOrderPaymentOrRefund(tx, {
        businessId: session.businessId,
        orderId: id,
        departmentId,
        paymentMethod: body.paymentMethod || 'cash',
        paymentType,
        amount: Number(body.amount || 0),
        actorUserId: session.userId,
        actorName: session.fullName,
        notes: String(body.notes || ''),
      })
    );

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
