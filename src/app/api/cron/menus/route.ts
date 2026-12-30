import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { recordAuditLog } from '@/lib/domain/audit';
import { executeMonitoredCronJob } from '@/lib/domain/cron-runner';
import { runMenuPublishingSweep } from '@/lib/menu/scheduler';
import { runDepartmentOrderEscalationSweep } from '@/lib/domain/order-workflow';
import { handleApiError } from '@/lib/utils/format';

async function executeMenuSweep(req: NextRequest) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }
  const db = await getDb();
  const triggerSource = auth.mode === 'cron_secret' ? 'scheduled' : 'manual';

  const execOutcome = await executeMonitoredCronJob(db, {
    jobKey: 'menus',
    triggerSource,
    run: async () => {
      const summary = await runMenuPublishingSweep(db);
      const escalatedDeptOrdersCount = await runDepartmentOrderEscalationSweep(db);
      const writeMenuAudit = (exec: typeof db) =>
        recordAuditLog(exec, {
          businessId: null,
          actorUserId: null,
          actorName: `Menu Cron (${auth.mode})`,
          action: 'cron_menu_publish_executed',
          entityType: 'scheduler',
          entityId: 'menus',
          newValue: { ...summary, escalatedDeptOrdersCount },
        });
      if (db.dialect === 'postgres') {
        await withPlatformAdminTransaction('gnv_cron_menus', writeMenuAudit);
      } else {
        await writeMenuAudit(db);
      }
      return {
        itemsProcessed: summary.published + escalatedDeptOrdersCount,
        itemsFailed: Number(summary.failed || 0),
        tenantsAffected: summary.checked,
        partialFailure: Number(summary.failed || 0) > 0,
        details: { ...summary, escalatedDeptOrdersCount },
      };
    },
  });

  if (!execOutcome.ok) {
    return NextResponse.json({ ok: false, error: execOutcome.error, executionId: execOutcome.executionId }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    status: execOutcome.status,
    executionId: execOutcome.executionId,
    durationMs: execOutcome.durationMs,
    executedBy: auth.mode,
    ...(execOutcome.data?.details || {}),
  });
}

export async function GET(req: NextRequest) {
  try {
    return await executeMenuSweep(req);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    return await executeMenuSweep(req);
  } catch (err) {
    return handleApiError(err);
  }
}
