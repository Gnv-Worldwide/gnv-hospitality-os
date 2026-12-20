import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { runScheduledMaintenance } from '@/lib/saas/maintenance';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const auth = await authorizeCronOrSuperAdmin(req);
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
    }
    const db = await getDb();
    const summary = await runScheduledMaintenance(db, new Date());
    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await authorizeCronOrSuperAdmin(req);
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const refDate = body?.referenceDate ? new Date(String(body.referenceDate)) : new Date();
    const db = await getDb();
    const summary = await runScheduledMaintenance(db, refDate);
    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    return handleApiError(err);
  }
}
