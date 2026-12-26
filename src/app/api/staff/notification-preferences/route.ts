import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import {
  getStaffNotificationPreferences,
  upsertStaffNotificationPreferences,
} from '@/lib/domain/order-workflow';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const runRead = (exec: Awaited<ReturnType<typeof getDb>>) =>
      getStaffNotificationPreferences(exec, session.userId);
    const preferences = session.businessId
      ? await withTenantTransaction(session.businessId, runRead)
      : await runRead(await getDb());
    return NextResponse.json({ preferences });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PUT(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const body = await parseBoundedJson<Record<string, any>>(req, 8 * 1024);
    const runWrite = (exec: Awaited<ReturnType<typeof getDb>>) =>
      upsertStaffNotificationPreferences(exec, {
        userId: session.userId,
        businessId: session.businessId,
        inAppEnabled: body.inAppEnabled !== undefined ? Boolean(body.inAppEnabled) : undefined,
        soundEnabled: body.soundEnabled !== undefined ? Boolean(body.soundEnabled) : undefined,
        pushEnabled: body.pushEnabled !== undefined ? Boolean(body.pushEnabled) : undefined,
        emailEnabled: body.emailEnabled !== undefined ? Boolean(body.emailEnabled) : undefined,
        mutedCategories: Array.isArray(body.mutedCategories) ? body.mutedCategories : undefined,
      });
    const preferences = session.businessId
      ? await withTenantTransaction(session.businessId, runWrite)
      : await runWrite(await getDb());
    return NextResponse.json({ ok: true, preferences });
  } catch (err) {
    return handleApiError(err);
  }
}
