import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
  hasPermission,
  requireAccountantSession,
  requirePermission,
  requireSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { applyPaymentToFolio } from '@/lib/domain/folios';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireAccountantSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT);

    const { id } = await context.params;
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const body = await req.json();
    const isDiscountAuth = hasPermission(session, PERMISSIONS.POS_DISCOUNT_APPLY);

    const result = await withTransaction((tx) =>
      applyPaymentToFolio(tx, {
        businessId: session.businessId,
        folioId: id,
        payments: body.payments || [],
        folioChargeId: body.folioChargeId || null,
        discountAmount: Number(body.discountAmount || 0),
        isDiscountAuthorized: isDiscountAuth,
        actorUserId: session.userId,
        actorName: session.fullName,
        notes: String(body.notes || ''),
        clientTxId: body.clientTxId || null,
      })
    );

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
