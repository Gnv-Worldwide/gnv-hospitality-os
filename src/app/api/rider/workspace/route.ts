import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { getRiderWorkspace, setRiderAvailability } from '@/lib/domain/delivery';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const session = requireRiderSession(raw);
    const db = await getDb();
    if (session.riderType === 'business_owned' && session.businessId) {
      await assertSubscriptionAccess(db, session.businessId);
    }
    const workspace = await getRiderWorkspace(db, session.riderId);
    return NextResponse.json({
      session: {
        userId: session.userId,
        fullName: session.fullName,
        email: session.email,
        riderId: session.riderId,
        riderType: session.riderType,
        businessId: session.businessId,
      },
      ...workspace,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const session = requireRiderSession(raw);
    const body = await req.json();
    const db = await getDb();
    if (session.riderType === 'business_owned' && session.businessId) {
      await assertSubscriptionAccess(db, session.businessId);
    }
    const availability = String(body.availabilityStatus || '') as 'offline' | 'available' | 'busy';
    if (!['offline', 'available', 'busy'].includes(availability)) {
      return NextResponse.json({ error: 'Invalid availabilityStatus' }, { status: 400 });
    }
    const result = await setRiderAvailability(db, session.riderId, availability);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return handleApiError(err);
  }
}
