import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertSameBusinessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { performReservationAction } from '@/lib/domain/reservations';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.CHECKIN_CHECKOUT);

    const { id } = await context.params;
    const body = await req.json();

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const res = (await db.prepare(`SELECT business_id, branch_id FROM reservations WHERE id = ?`).get(id)) as
      | { business_id: string; branch_id: string }
      | undefined;
    if (!res) {
      return NextResponse.json({ error: 'Reservation not found' }, { status: 404 });
    }
    await assertSameBusinessOrAlert(session, res.business_id, `reservation ${body.action}`);
    await assertBranchAccessOrAlert(session, res.branch_id, `reservation ${body.action}`, { tx: db });

    const hasIdPayload = Boolean(
      body.idDetails &&
        (body.idDetails.idType || body.idDetails.idNumber || body.idDetails.idDocumentDataUrl)
    );
    if (hasIdPayload) {
      requirePermission(session, PERMISSIONS.GUEST_ID_MANAGE);
    }

    const result = await withTenantTransaction(session.businessId, (tx) =>
      performReservationAction(tx, {
        businessId: session.businessId,
        reservationId: id,
        action: body.action,
        actorUserId: session.userId,
        actorName: session.fullName,
        newCheckOutDate: body.newCheckOutDate,
        paymentAmount: body.paymentAmount !== undefined ? Number(body.paymentAmount) : undefined,
        paymentMethod: body.paymentMethod,
        idDetails: body.idDetails,
      })
    );

    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
