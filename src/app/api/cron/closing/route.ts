import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { recordAuditLog } from '@/lib/domain/audit';
import { runAutoShiftClosingSweep } from '@/lib/domain/shifts';
import { runDepartmentOrderEscalationSweep } from '@/lib/domain/order-workflow';
import { recoverStaleRefundOperations } from '@/lib/domain/refund-recovery';
import { handleApiError } from '@/lib/utils/format';

async function executeClosingSweep(req: NextRequest) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }

  const db = await getDb();
  const closedShiftsCount = await runAutoShiftClosingSweep(db);
  const escalatedDeptOrdersCount = await runDepartmentOrderEscalationSweep(db);
  const refundRecovery = await recoverStaleRefundOperations(db, {
    includePendingReconciliation: true,
    limit: 25,
    maxExecutionMs: 25_000,
  });
  const executedAt = new Date().toISOString();

  const recordCronAudit = (exec: typeof db) =>
    recordAuditLog(exec, {
      businessId: null,
      actorUserId: null,
      actorName: `Daily Closing Cron (${auth.mode})`,
      action: 'cron_daily_sales_closing_executed',
      entityType: 'scheduler',
      entityId: 'closing',
      newValue: { closedShiftsCount, escalatedDeptOrdersCount, refundRecovery, executedAt },
    });

  if (db.dialect === 'postgres') {
    await withPlatformAdminTransaction('gnv_cron_closing', recordCronAudit);
  } else {
    await recordCronAudit(db);
  }

  return NextResponse.json({
    ok: true,
    executedBy: auth.mode,
    closedShiftsCount,
    escalatedDeptOrdersCount,
    refundRecovery,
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
