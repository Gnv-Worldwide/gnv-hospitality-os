import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { purgeExpiredGuestIdDocuments } from '@/lib/domain/guest-registration';
import { recordAuditLog } from '@/lib/domain/audit';
import { handleApiError } from '@/lib/utils/format';

async function executeRetentionPurge(req: NextRequest, requestedBusinessId?: string) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }

  const db = await getDb();
  const businessScope = requestedBusinessId?.trim() || undefined;
  const result = await purgeExpiredGuestIdDocuments(db, businessScope);

  if (businessScope) {
    await recordAuditLog(db, {
      businessId: businessScope,
      actorUserId: null,
      actorName: `Retention Cron (${auth.mode})`,
      action: 'guest_id_retention_cron_executed',
      entityType: 'guest_registration',
      entityId: businessScope,
      newValue: result,
    });
  }

  return NextResponse.json({
    ok: true,
    executedBy: auth.mode,
    purgedCount: result.purgedCount,
    failedCount: result.failedCount,
  });
}

// Supports both Vercel Cron (`GET` with Authorization: Bearer CRON_SECRET) and manual/scheduler `POST`.
export async function GET(req: NextRequest) {
  try {
    const businessId = new URL(req.url).searchParams.get('businessId') || undefined;
    return await executeRetentionPurge(req, businessId);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const businessId = body?.businessId ? String(body.businessId) : undefined;
    return await executeRetentionPurge(req, businessId);
  } catch (err) {
    return handleApiError(err);
  }
}
