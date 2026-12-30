import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { recordAuditLog } from '@/lib/domain/audit';
import { executeMonitoredCronJob } from '@/lib/domain/cron-runner';
import { runEmailCentreSweep } from '@/lib/email/centre';
import { DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

async function executeEmailCron(req: NextRequest, refDate: Date) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }
  const db = await getDb();
  const triggerSource = auth.mode === 'cron_secret' ? 'scheduled' : 'manual';
  const execOutcome = await executeMonitoredCronJob(db, {
    jobKey: 'emails',
    triggerSource,
    run: async () => {
      const emailQueue = await runEmailCentreSweep(db, refDate);
      const writeAudit = (exec: typeof db) =>
        recordAuditLog(exec, {
          businessId: null,
          actorUserId: null,
          actorName: `Email Scheduler Cron (${auth.mode})`,
          action: 'email_scheduler_cron_executed',
          entityType: 'scheduler',
          entityId: 'emails',
          newValue: { emailQueue },
        });
      if (db.dialect === 'postgres') {
        await withPlatformAdminTransaction('gnv_cron_emails', writeAudit);
      } else {
        await writeAudit(db);
      }
      return {
        itemsProcessed: emailQueue.campaignsTriggered + emailQueue.retriedCount,
        itemsFailed: Number(emailQueue.failed || 0),
        partialFailure: Number(emailQueue.failed || 0) > 0,
        details: { emailQueue },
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
    return await executeEmailCron(req, new Date());
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await parseBoundedJson<Record<string, any>>(req, 8 * 1024).catch((err) => {
      if (err instanceof DomainError && err.status === 413) throw err;
      return {} as Record<string, any>;
    });
    const refDate = body?.referenceDate ? new Date(String(body.referenceDate)) : new Date();
    return await executeEmailCron(req, refDate);
  } catch (err) {
    return handleApiError(err);
  }
}
