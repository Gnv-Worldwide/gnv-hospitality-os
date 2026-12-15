import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { getCurrentSession } from '@/lib/auth/session';
import { runScheduledMaintenance } from '@/lib/saas/maintenance';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const cronSecret = process.env.CRON_SECRET?.trim();
    const authHeader = req.headers.get('authorization');
    const bearerMatch = Boolean(cronSecret && authHeader === `Bearer ${cronSecret}`);

    if (!bearerMatch) {
      const session = await getCurrentSession(req);
      if (!session || session.portalType !== 'platform_admin') {
        return NextResponse.json({ error: 'Cron secret or Super Admin authorization required' }, { status: 401 });
      }
    }

    const db = await getDb();
    const summary = await runScheduledMaintenance(db);
    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    return handleApiError(err);
  }
}
