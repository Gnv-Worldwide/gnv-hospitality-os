import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { respondToRiderAssignment } from '@/lib/domain/delivery';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const raw = await requireSession(req);
    const session = requireRiderSession(raw);
    const { id } = await context.params;
    const body = await req.json();
    const decision = String(body.decision || '') as 'accept' | 'decline';
    if (!['accept', 'decline'].includes(decision)) {
      return NextResponse.json({ error: 'decision must be accept or decline' }, { status: 400 });
    }

    const db = await getDb();
    if (session.riderType === 'business_owned' && session.businessId) {
      await assertSubscriptionAccess(db, session.businessId);
    }
    if (decision === 'accept') {
      const deliv = (await db
        .prepare(`SELECT business_id, rider_id FROM deliveries WHERE id = ?`)
        .get(id)) as { business_id: string; rider_id: string | null } | undefined;
      if (deliv) {
        if (session.riderType === 'business_owned' && session.businessId && deliv.business_id !== session.businessId) {
          return NextResponse.json({ error: 'Cross-tenant delivery access forbidden' }, { status: 403 });
        }
        await assertSubscriptionAccess(db, deliv.business_id);
      }
    }
    const result = await respondToRiderAssignment(db, {
      deliveryId: id,
      riderId: session.riderId,
      userId: session.userId,
      decision,
      reason: body.reason ? String(body.reason) : undefined,
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return handleApiError(err);
  }
}
