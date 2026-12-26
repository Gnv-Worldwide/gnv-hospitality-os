import { NextRequest, NextResponse } from 'next/server';
import { getDb, withRiderTransaction, withTenantTransaction } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { getRiderWorkspace, setRiderAvailability } from '@/lib/domain/delivery';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const session = requireRiderSession(raw);
    const db = await getDb();
    const runWorkspaceRead = async (exec: Awaited<ReturnType<typeof getDb>>) => {
      if (session.riderType === 'business_owned' && session.businessId) {
        await assertSubscriptionAccess(exec, session.businessId);
      }
      return getRiderWorkspace(exec, session.riderId);
    };
    const workspace =
      session.businessId
        ? await withTenantTransaction(session.businessId, runWorkspaceRead)
        : db.dialect === 'postgres'
          ? await withRiderTransaction(session.userId, session.riderId, runWorkspaceRead)
          : await runWorkspaceRead(db);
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
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const db = await getDb();
    const runAvailability = async (exec: Awaited<ReturnType<typeof getDb>>) => {
      if (session.riderType === 'business_owned' && session.businessId) {
        await assertSubscriptionAccess(exec, session.businessId);
      }
      const avail = String(body.availabilityStatus || '') as 'offline' | 'available' | 'busy';
      if (!['offline', 'available', 'busy'].includes(avail)) {
        return { invalid: true as const };
      }
      const res = await setRiderAvailability(exec, session.riderId, avail);
      return { invalid: false as const, res };
    };
    const out = session.businessId
      ? await withTenantTransaction(session.businessId, runAvailability)
      : db.dialect === 'postgres'
        ? await withRiderTransaction(session.userId, session.riderId, runAvailability)
        : await runAvailability(db);
    if (out.invalid) {
      return NextResponse.json({ error: 'Invalid availabilityStatus' }, { status: 400 });
    }
    return NextResponse.json({ ok: true, ...out.res });
  } catch (err) {
    return handleApiError(err);
  }
}
