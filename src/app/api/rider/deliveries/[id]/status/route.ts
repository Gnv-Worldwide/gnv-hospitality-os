import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { updateDeliveryMilestone } from '@/lib/domain/delivery';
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
