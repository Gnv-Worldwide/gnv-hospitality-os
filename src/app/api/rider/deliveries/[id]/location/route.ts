import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { recordRiderGpsLocation } from '@/lib/domain/delivery';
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
