import { NextRequest, NextResponse } from 'next/server';
import { getDb, withRiderTransaction, withTenantTransaction } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { respondToRiderAssignment } from '@/lib/domain/delivery';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const raw = await requireSession(req);
    const session = requireRiderSession(raw);
    const { id } = await context.params;
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const decision = String(body.decision || '') as 'accept' | 'decline';
    if (!['accept', 'decline'].includes(decision)) {
      return NextResponse.json({ error: 'decision must be accept or decline' }, { status: 400 });
    }

    const db = await getDb();
    if (!session.businessId && db.dialect === 'postgres') {
      const deliv = (await withRiderTransaction(session.userId, session.riderId, (rTx) =>
        rTx.prepare(`SELECT business_id, rider_id FROM deliveries WHERE id = ?`).get(id)
      )) as { business_id: string; rider_id: string | null } | undefined;
      if (decision === 'accept' && deliv) {
        await withTenantTransaction(deliv.business_id, (bizTx) =>
          assertSubscriptionAccess(bizTx, deliv.business_id)
        );
      }
    }

    const runRespond = async (exec: Awaited<ReturnType<typeof getDb>>) => {
      if (session.riderType === 'business_owned' && session.businessId) {
        await assertSubscriptionAccess(exec, session.businessId);
      } else if (decision === 'accept' && db.dialect !== 'postgres') {
        const deliv = (await exec
          .prepare(`SELECT business_id, rider_id FROM deliveries WHERE id = ?`)
          .get(id)) as { business_id: string; rider_id: string | null } | undefined;
        if (deliv) {
          if (session.riderType === 'business_owned' && session.businessId && deliv.business_id !== session.businessId) {
            return { status: 403 as const, error: 'Cross-tenant delivery access forbidden' };
          }
          await assertSubscriptionAccess(exec, deliv.business_id);
        }
      }
      const res = await respondToRiderAssignment(exec, {
        deliveryId: id,
        riderId: session.riderId,
        userId: session.userId,
        decision,
        reason: body.reason ? String(body.reason) : undefined,
      });
      return { status: 200 as const, res };
    };
    const outcome = session.businessId
      ? await withTenantTransaction(session.businessId, runRespond)
      : db.dialect === 'postgres'
        ? await withRiderTransaction(session.userId, session.riderId, runRespond)
        : await runRespond(db);

    if (outcome.status === 403) {
      return NextResponse.json({ error: outcome.error }, { status: 403 });
    }
    return NextResponse.json({ ok: true, ...outcome.res });
  } catch (err) {
    return handleApiError(err);
  }
}
