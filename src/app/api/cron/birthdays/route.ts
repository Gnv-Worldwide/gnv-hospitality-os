import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { recordAuditLog } from '@/lib/domain/audit';
import { runCeoBirthdayGreetingSweep } from '@/lib/domain/ceo-birthdays';
import { executeMonitoredCronJob } from '@/lib/domain/cron-runner';
import { DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

async function executeBirthdayCron(
  req: NextRequest,
  options: { referenceDate: Date; bypassTimeWindowCheck: boolean; dryRun: boolean }
) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }
  const db = await getDb();
  const triggerSource = auth.mode === 'cron_secret' ? 'scheduled' : 'manual';
  const allowWindowBypass =
    auth.mode === 'cron_secret' ? false : Boolean(options.bypassTimeWindowCheck);

  const execOutcome = await executeMonitoredCronJob(db, {
    jobKey: 'birthdays',
    triggerSource,
    run: async () => {
      const summary = await runCeoBirthdayGreetingSweep(db, {
        referenceDate: options.referenceDate,
        bypassTimeWindowCheck: allowWindowBypass,
        dryRun: options.dryRun,
      });

      const writeAudit = (exec: typeof db) =>
        recordAuditLog(exec, {
          businessId: null,
          actorUserId: null,
          actorName: `CEO Birthday Scheduler (${auth.mode})`,
          action: 'ceo_birthday_cron_executed',
          entityType: 'scheduler',
          entityId: 'birthdays',
          newValue: {
            lagosDate: summary.lagosDate,
            lagosTime: summary.lagosTime,
            skippedBeforeWindow: summary.skippedBeforeWindow,
            eligibleCount: summary.eligibleCount,
            sentCount: summary.sentCount,
            failedCount: summary.failedCount,
            skippedOptedOut: summary.skippedOptedOut,
            skippedInvalidOrUnverified: summary.skippedInvalidOrUnverified,
          },
        });

      if (db.dialect === 'postgres') {
        await withPlatformAdminTransaction('gnv_cron_birthdays', writeAudit);
      } else {
        await writeAudit(db);
      }

      return {
        itemsProcessed: summary.sentCount,
        itemsFailed: summary.failedCount,
        tenantsAffected: summary.eligibleCount,
        partialFailure: summary.failedCount > 0,
        details: { birthdaySweep: summary },
      };
    },
  });

  if (!execOutcome.ok) {
    return NextResponse.json(
      { ok: false, error: execOutcome.error, executionId: execOutcome.executionId },
      { status: 500 }
    );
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
    return await executeBirthdayCron(req, {
      referenceDate: new Date(),
      bypassTimeWindowCheck: false,
      dryRun: false,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await parseBoundedJson<Record<string, unknown>>(req, 8 * 1024).catch((err) => {
      if (err instanceof DomainError && err.status === 413) throw err;
      return {} as Record<string, unknown>;
    });
    const refDate = body?.referenceDate ? new Date(String(body.referenceDate)) : new Date();
    if (Number.isNaN(refDate.getTime())) {
      return NextResponse.json({ error: 'Invalid referenceDate.' }, { status: 400 });
    }
    return await executeBirthdayCron(req, {
      referenceDate: refDate,
      bypassTimeWindowCheck: Boolean(body?.bypassTimeWindowCheck),
      dryRun: Boolean(body?.dryRun),
    });
  } catch (err) {
    return handleApiError(err);
  }
}
