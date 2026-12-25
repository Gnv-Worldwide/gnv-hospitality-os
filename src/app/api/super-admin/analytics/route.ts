import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { exportPlatformAnalytics, getPlatformBusinessAnalytics } from '@/lib/domain/platform-analytics';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { searchParams } = new URL(req.url);
    const requestedBizId = searchParams.get('businessId')?.trim() || '';
    const format = searchParams.get('format');

    // Tenant CEO self-analytics only
    if (rawSession.portalType !== 'platform_admin') {
      if (rawSession.portalType !== 'ceo' || !rawSession.businessId) {
        return NextResponse.json({ error: 'Forbidden: CEO or platform admin authority required.' }, { status: 403 });
      }
      if (requestedBizId && requestedBizId !== rawSession.businessId) {
        return NextResponse.json({ error: 'Forbidden: cannot view another business performance analytics.' }, { status: 403 });
      }
      if (format === 'csv' || format === 'xlsx') {
        const exp =
          db.dialect === 'postgres'
            ? await withTenantTransaction(rawSession.businessId, (tx) =>
                exportPlatformAnalytics(tx, format, rawSession.businessId)
              )
            : await exportPlatformAnalytics(db, format, rawSession.businessId);
        return new NextResponse(typeof exp.body === 'string' ? exp.body : new Uint8Array(exp.body), {
          status: 200,
          headers: {
            'Content-Type': exp.mimeType,
            'Content-Disposition': `attachment; filename="${exp.filename}"`,
            'Cache-Control': 'no-store, private',
          },
        });
      }
      const data =
        db.dialect === 'postgres'
          ? await withTenantTransaction(rawSession.businessId, (tx) =>
              getPlatformBusinessAnalytics(tx, { scopedBusinessId: rawSession.businessId })
            )
          : await getPlatformBusinessAnalytics(db, { scopedBusinessId: rawSession.businessId });
      return NextResponse.json(data);
    }

    const loadPlatform = async (exec: typeof db) => {
      const { authority } = await requirePlatformPermission(rawSession, PLATFORM_PERMISSIONS.ANALYTICS_VIEW, {
        db: exec,
        targetBusinessId: requestedBizId || undefined,
      });

      const scopedBiz =
        requestedBizId ||
        (authority.assignedBusinessIds.length === 1 && !authority.isRootAdmin
          ? authority.assignedBusinessIds[0]
          : undefined);

      if (format === 'csv' || format === 'xlsx') {
        return exportPlatformAnalytics(exec, format, scopedBiz || null);
      }
      return getPlatformBusinessAnalytics(exec, { scopedBusinessId: scopedBiz || null });
    };

    const res =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(rawSession.userId, loadPlatform)
        : await loadPlatform(db);

    if (format === 'csv' || format === 'xlsx') {
      const exp = res as { body: Uint8Array | string; mimeType: string; filename: string };
      return new NextResponse(typeof exp.body === 'string' ? exp.body : new Uint8Array(exp.body), {
        status: 200,
        headers: {
          'Content-Type': exp.mimeType,
          'Content-Disposition': `attachment; filename="${exp.filename}"`,
          'Cache-Control': 'no-store, private',
        },
      });
    }

    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}
