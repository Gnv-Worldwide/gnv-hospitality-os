import { NextRequest, NextResponse } from 'next/server';
import {
  withPlatformAdminTransaction,
  withRiderTransaction,
  withTenantTransaction,
  type DbClient,
} from '@/lib/db/client';
import { AuthError, requireSession, type AuthSession } from '@/lib/auth/session';
import {
  getStaffNotificationPreferences,
  upsertStaffNotificationPreferences,
} from '@/lib/domain/order-workflow';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

function runWithStaffNotificationTx<T>(session: AuthSession, fn: (exec: DbClient) => Promise<T>): Promise<T> {
  if (session.businessId) {
    return withTenantTransaction(session.businessId, fn);
  }
  if (session.riderId) {
    return withRiderTransaction(session.userId, session.riderId, fn);
  }
  if (session.portalType === 'platform_admin') {
    return withPlatformAdminTransaction(session.userId, fn);
  }
  throw new AuthError('Staff, rider, or administrator context is required.', 403, 'FORBIDDEN_PORTAL');
}

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const preferences = await runWithStaffNotificationTx(session, (tx) =>
      getStaffNotificationPreferences(tx, session.userId)
    );
    return NextResponse.json({ preferences });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PUT(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const body = await parseBoundedJson<Record<string, any>>(req, 8 * 1024);
    const preferences = await runWithStaffNotificationTx(session, (tx) =>
      upsertStaffNotificationPreferences(tx, {
        userId: session.userId,
        businessId: session.businessId,
        inAppEnabled: body.inAppEnabled !== undefined ? Boolean(body.inAppEnabled) : undefined,
        soundEnabled: body.soundEnabled !== undefined ? Boolean(body.soundEnabled) : undefined,
        pushEnabled: body.pushEnabled !== undefined ? Boolean(body.pushEnabled) : undefined,
        emailEnabled: body.emailEnabled !== undefined ? Boolean(body.emailEnabled) : undefined,
        mutedCategories: Array.isArray(body.mutedCategories) ? body.mutedCategories : undefined,
      })
    );
    return NextResponse.json({ ok: true, preferences });
  } catch (err) {
    return handleApiError(err);
  }
}
