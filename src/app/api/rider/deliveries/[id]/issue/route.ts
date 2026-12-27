import { NextRequest, NextResponse } from 'next/server';
import { getDb, withRiderTransaction, withTenantTransaction } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { reportDeliveryIssue } from '@/lib/domain/delivery';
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
    const db = await getDb();
    if (!session.businessId && db.dialect === 'postgres') {
      const preDeliv = (await withRiderTransaction(session.userId, session.riderId, (rTx) =>
        rTx.prepare(`SELECT business_id, rider_id, status FROM deliveries WHERE id = ?`).get(id)
      )) as { business_id: string; rider_id: string | null; status: string } | undefined;
      if (!preDeliv) {
        return NextResponse.json({ error: 'Delivery not found' }, { status: 404 });
      }
      if (preDeliv.rider_id !== session.riderId) {
        return NextResponse.json({ error: 'Forbidden: delivery not assigned to this rider' }, { status: 403 });
      }
      if (['awaiting_prep', 'awaiting_rider', 'rider_assigned'].includes(preDeliv.status)) {
        await withTenantTransaction(preDeliv.business_id, (bizTx) =>
          assertSubscriptionAccess(bizTx, preDeliv.business_id)
        );
      }
    }

    const runIssue = async (exec: Awaited<ReturnType<typeof getDb>>) => {
      // Ensure rider owns this delivery
      const deliv = (await exec
        .prepare(`SELECT business_id, rider_id, status FROM deliveries WHERE id = ?`)
        .get(id)) as { business_id: string; rider_id: string | null; status: string } | undefined;
      if (!deliv) {
        return { error: 'Delivery not found', status: 404 as const };
      }
      if (deliv.rider_id !== session.riderId) {
        return { error: 'Forbidden: delivery not assigned to this rider', status: 403 as const };
      }
      if (
        (session.businessId || db.dialect !== 'postgres') &&
        (session.riderType === 'business_owned' || ['awaiting_prep', 'awaiting_rider', 'rider_assigned'].includes(deliv.status))
      ) {
        await assertSubscriptionAccess(exec, deliv.business_id);
      }

      const result = await reportDeliveryIssue(exec, {
        deliveryId: id,
        reportedByUserId: session.userId,
        reportedByRole: 'rider',
        issueType: String(body.issueType || 'other'),
        severity: body.severity || 'medium',
        description: String(body.description || ''),
      });
      return { status: 201 as const, result };
    };
    const out = session.businessId
      ? await withTenantTransaction(session.businessId, runIssue)
      : db.dialect === 'postgres'
        ? await withRiderTransaction(session.userId, session.riderId, runIssue)
        : await runIssue(db);

    if (out.status !== 201) {
      return NextResponse.json({ error: out.error }, { status: out.status });
    }
    return NextResponse.json({ ok: true, ...out.result }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
