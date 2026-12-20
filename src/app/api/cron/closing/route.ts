import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { recordAuditLog } from '@/lib/domain/audit';
import { runAutoShiftClosingSweep } from '@/lib/domain/shifts';
import { runDepartmentOrderEscalationSweep } from '@/lib/domain/order-workflow';
import { handleApiError } from '@/lib/utils/format';

async function executeClosingSweep(req: NextRequest) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }

  const db = await getDb();
  const closedShiftsCount = await runAutoShiftClosingSweep(db);
  const escalatedDeptOrdersCount = await runDepartmentOrderEscalationSweep(db);
  const executedAt = new Date().toISOString();

  await recordAuditLog(db, {
    businessId: null,
    actorUserId: null,
    actorName: `Daily Closing Cron (${auth.mode})`,
    action: 'cron_daily_sales_closing_executed',
    entityType: 'scheduler',
    entityId: 'closing',
    newValue: { closedShiftsCount, escalatedDeptOrdersCount, executedAt },
  });

  return NextResponse.json({
    ok: true,
    executedBy: auth.mode,
    closedShiftsCount,
    escalatedDeptOrdersCount,
    executedAt,
  });
}

export async function GET(req: NextRequest) {
  try {
    return await executeClosingSweep(req);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    return await executeClosingSweep(req);
  } catch (err) {
    return handleApiError(err);
  }
}
