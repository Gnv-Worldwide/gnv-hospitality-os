import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { runDepartmentOrderEscalationSweep } from '@/lib/domain/order-workflow';
import { handleApiError } from '@/lib/utils/format';

async function executeSweep(req: NextRequest) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }
  const db = await getDb();
  const escalatedCount = await runDepartmentOrderEscalationSweep(db);
  return NextResponse.json({
    ok: true,
    executedBy: auth.mode,
    escalatedCount,
    executedAt: new Date().toISOString(),
  });
}

export async function GET(req: NextRequest) {
  try {
    return await executeSweep(req);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    return await executeSweep(req);
  } catch (err) {
    return handleApiError(err);
  }
}
