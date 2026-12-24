import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { reconcileRiderCashRemittance } from '@/lib/domain/delivery';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    if (!body.deliveryId) {
      return NextResponse.json({ error: 'deliveryId is required' }, { status: 400 });
    }
    const deliv = (await db
      .prepare(`SELECT id, branch_id FROM deliveries WHERE id = ? AND business_id = ?`)
      .get(String(body.deliveryId), session.businessId)) as { id: string; branch_id: string } | undefined;
    if (deliv?.branch_id) {
      await assertBranchAccessOrAlert(session, deliv.branch_id, 'reconcile rider cash remittance', { tx: db });
    }

    const result = await reconcileRiderCashRemittance(db, {
      deliveryId: String(body.deliveryId),
      businessId: session.businessId,
      amountRemitted: Number(body.amountRemitted || 0),
      riderPayoutAmount: body.riderPayoutAmount !== undefined ? Number(body.riderPayoutAmount) : undefined,
      notes: body.notes ? String(body.notes) : undefined,
      idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : undefined,
      actorUserId: session.userId,
      actorName: session.fullName,
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return handleApiError(err);
  }
}
