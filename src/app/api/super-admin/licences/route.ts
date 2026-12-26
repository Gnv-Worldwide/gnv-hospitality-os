import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import {
  assertBusinessInSpecialistScope,
  getSpecialistScopedBusinessIds,
  PLATFORM_PERMISSIONS,
  requirePlatformPermission,
} from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { listPlatformLicences, performLicenceAdminAction } from '@/lib/saas/licensing';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { searchParams } = new URL(req.url);
    const q = searchParams.get('q') || undefined;
    const status = searchParams.get('status') || undefined;

    const load = async (exec: typeof db) => {
      const { authority } = await requirePlatformPermission(
        rawSession,
        [PLATFORM_PERMISSIONS.SUBSCRIPTION_VIEW, PLATFORM_PERMISSIONS.BILLING_VIEW],
        { db: exec }
      );
      const licences = await listPlatformLicences(exec, {
        q,
        status,
        allowedBusinessIds: getSpecialistScopedBusinessIds(authority),
      });
      return { licences };
    };

    const payload =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(rawSession.userId, load) : await load(db);
    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const body = await parseBoundedJson<{
      licenceId: string;
      action: 'validate' | 'revoke' | 'reissue_hash';
      reason?: string;
    }>(req, 16 * 1024);

    if (!body.licenceId || !['validate', 'revoke', 'reissue_hash'].includes(String(body.action || ''))) {
      return NextResponse.json({ error: 'Valid licenceId and action required.' }, { status: 400 });
    }

    const requiredPerm =
      body.action === 'validate'
        ? [PLATFORM_PERMISSIONS.SUBSCRIPTION_VIEW, PLATFORM_PERMISSIONS.BILLING_VIEW]
        : PLATFORM_PERMISSIONS.SUBSCRIPTION_MANAGE;

    const run = async (exec: typeof db) => {
      const { session: admin, authority } = await requirePlatformPermission(rawSession, requiredPerm, { db: exec });
      const licRow = (await exec
        .prepare(`SELECT business_id FROM licences WHERE id = ? OR licence_number = ? LIMIT 1`)
        .get(String(body.licenceId), String(body.licenceId))) as { business_id: string } | undefined;
      if (licRow) {
        assertBusinessInSpecialistScope(authority, licRow.business_id, 'manage licences for this business');
      }
      return performLicenceAdminAction(exec, {
        licenceId: String(body.licenceId),
        action: body.action,
        reason: body.reason ? String(body.reason) : undefined,
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
    };

    const result =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(rawSession.userId, run) : await run(db);
    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
