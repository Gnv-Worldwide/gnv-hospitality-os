import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { respondToRiderAssignment } from '@/lib/domain/delivery';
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
