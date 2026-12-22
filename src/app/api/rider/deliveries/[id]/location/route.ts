import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { recordRiderGpsLocation } from '@/lib/domain/delivery';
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

    const result = await recordRiderGpsLocation(db, {
      deliveryId: id,
      riderId: session.riderId,
      latitude: Number(body.latitude),
      longitude: Number(body.longitude),
      accuracyM: body.accuracyM !== undefined ? Number(body.accuracyM) : undefined,
      heading: body.heading !== undefined ? Number(body.heading) : undefined,
      speedMps: body.speedMps !== undefined ? Number(body.speedMps) : undefined,
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return handleApiError(err);
  }
}
