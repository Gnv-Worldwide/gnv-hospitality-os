import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { updateDeliveryMilestone } from '@/lib/domain/delivery';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

const ALLOWED_RIDER_MILESTONES = [
  'arrived_at_pickup',
  'picked_up',
  'on_the_way',
  'arrived_at_destination',
  'delivered',
  'completed',
] as const;

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const raw = await requireSession(req);
    const session = requireRiderSession(raw);
    const { id } = await context.params;
    const body = await req.json();
    const newStatus = String(body.status || '') as (typeof ALLOWED_RIDER_MILESTONES)[number];
    if (!ALLOWED_RIDER_MILESTONES.includes(newStatus)) {
      return NextResponse.json(
        { error: `Invalid rider milestone status. Allowed: ${ALLOWED_RIDER_MILESTONES.join(', ')}` },
        { status: 400 }
      );
    }

    const db = await getDb();
    const deliv = (await db
      .prepare(`SELECT business_id, rider_id, status FROM deliveries WHERE id = ?`)
      .get(id)) as { business_id: string; rider_id: string | null; status: string } | undefined;
    if (!deliv) {
      return NextResponse.json({ error: 'Delivery not found' }, { status: 404 });
    }
    if (deliv.rider_id !== session.riderId) {
      return NextResponse.json({ error: 'Forbidden: delivery not assigned to this rider' }, { status: 403 });
    }
    if (session.riderType === 'business_owned' || ['awaiting_prep', 'awaiting_rider', 'rider_assigned'].includes(deliv.status)) {
      await assertSubscriptionAccess(db, deliv.business_id);
    }

    const result = await updateDeliveryMilestone(db, {
      deliveryId: id,
      riderId: session.riderId,
      actorUserId: session.userId,
      actorName: session.fullName,
      newStatus,
      cashCollected:
        body.cashCollected !== undefined && body.cashCollected !== null
          ? Number(body.cashCollected)
          : undefined,
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return handleApiError(err);
  }
}
