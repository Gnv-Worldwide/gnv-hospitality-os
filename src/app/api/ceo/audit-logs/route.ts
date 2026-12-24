import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireCeoSession, requireSession } from '@/lib/auth/session';
import { queryEnterpriseAuditLogs } from '@/lib/domain/workforce';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const session = await requireCeoSession(rawSession, db);

    const sp = req.nextUrl.searchParams;
    const data = await queryEnterpriseAuditLogs(session, {
      branchId: sp.get('branchId'),
      action: sp.get('action'),
      entityType: sp.get('entityType'),
      entityId: sp.get('entityId'),
      actorUserId: sp.get('actorUserId'),
      search: sp.get('search'),
      dateFrom: sp.get('dateFrom'),
      dateTo: sp.get('dateTo'),
      page: Number(sp.get('page') || 1),
      limit: Number(sp.get('limit') || 40),
    });

    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
