import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { executeMonitoredCronJob } from '@/lib/domain/cron-runner';
import { runScheduledMaintenance } from '@/lib/saas/maintenance';
import { handleApiError } from '@/lib/utils/format';

async function executeSubscriptionsSweep(req: NextRequest) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }
  const db = await getDb();
  const triggerSource = auth.mode === 'cron_secret' ? 'scheduled' : 'manual';

  const execOutcome = await executeMonitoredCronJob(db, {
    jobKey: 'subscriptions',
    triggerSource,
    run: async () => {
      const summary = await runScheduledMaintenance(db);
      const failedCount =
        Number(summary.lifecycle?.failedTenants || 0) +
        Number(summary.emailQueue?.failed || 0) +
        Number(summary.guestIdRetention?.failedCount || 0);
      return {
        itemsProcessed: summary.lifecycle?.checked || 0,
        itemsFailed: failedCount,
        tenantsAffected: summary.lifecycle?.checked || 0,
        partialFailure: failedCount > 0,
        details: summary,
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
    ...(execOutcome.data?.details || {}),
  });
}

export async function GET(req: NextRequest) {
  try {
    return await executeSubscriptionsSweep(req);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    return await executeSubscriptionsSweep(req);
  } catch (err) {
    return handleApiError(err);
  }
}
