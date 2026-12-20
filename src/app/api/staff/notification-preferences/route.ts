import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import {
  getStaffNotificationPreferences,
  upsertStaffNotificationPreferences,
} from '@/lib/domain/order-workflow';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();
    const preferences = await getStaffNotificationPreferences(db, session.userId);
    return NextResponse.json({ preferences });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PUT(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const body = await req.json();
    const db = await getDb();
    const preferences = await upsertStaffNotificationPreferences(db, {
      userId: session.userId,
      businessId: session.businessId,
      inAppEnabled: body.inAppEnabled !== undefined ? Boolean(body.inAppEnabled) : undefined,
      soundEnabled: body.soundEnabled !== undefined ? Boolean(body.soundEnabled) : undefined,
      pushEnabled: body.pushEnabled !== undefined ? Boolean(body.pushEnabled) : undefined,
      emailEnabled: body.emailEnabled !== undefined ? Boolean(body.emailEnabled) : undefined,
      mutedCategories: Array.isArray(body.mutedCategories) ? body.mutedCategories : undefined,
    });
    return NextResponse.json({ ok: true, preferences });
  } catch (err) {
    return handleApiError(err);
  }
}
