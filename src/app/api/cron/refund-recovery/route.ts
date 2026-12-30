import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { recordAuditLog } from '@/lib/domain/audit';
import { executeMonitoredCronJob } from '@/lib/domain/cron-runner';
import { recoverStaleRefundOperations } from '@/lib/domain/refund-recovery';
import { handleApiError } from '@/lib/utils/format';

async function executeRefundRecovery(req: NextRequest) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }

  const db = await getDb();
  const { searchParams } = new URL(req.url);
  const limit = Math.max(1, Math.min(50, Number(searchParams.get('limit') || 25)));
  const maxExecutionMs = Math.max(2000, Math.min(45_000, Number(searchParams.get('maxExecutionMs') || 25_000)));
  const triggerSource = auth.mode === 'cron_secret' ? 'scheduled' : 'manual';

  const execOutcome = await executeMonitoredCronJob(db, {
    jobKey: 'refund-recovery',
    triggerSource,
    run: async () => {
      const summary = await recoverStaleRefundOperations(db, {
        includePendingReconciliation: true,
        limit,
        maxExecutionMs,
      });

      const executedAt = new Date().toISOString();
      const writeRecoveryAudit = (exec: typeof db) =>
        recordAuditLog(exec, {
          businessId: null,
          actorUserId: null,
          actorName: `Refund Recovery Cron (${auth.mode})`,
          action: 'cron_refund_recovery_executed',
          entityType: 'scheduler',
          entityId: 'refund-recovery',
          newValue: { ...summary, executedAt },
        });
      if (db.dialect === 'postgres') {
        await withPlatformAdminTransaction('gnv_cron_refund_recovery', writeRecoveryAudit);
      } else {
        await writeRecoveryAudit(db);
      }

      return {
        itemsProcessed: Number(summary.recoveredCompleted || 0),
        itemsFailed: Number(summary.markedFailed || 0),
        partialFailure: Number(summary.markedFailed || 0) > 0,
        details: { ...summary, executedAt },
      };
    },
  });

  if (!execOutcome.ok) {
    return NextResponse.json({ ok: false, error: execOutcome.error, executionId: execOutcome.executionId }, { status: 500 });
  }

  if (execOutcome.status === 'skipped_locked') {
    return NextResponse.json({
      ok: true,
      status: execOutcome.status,
      executionId: execOutcome.executionId,
      durationMs: execOutcome.durationMs,
      executedBy: auth.mode,
      scanned: 0,
      recoveredCompleted: 0,
      preservedPending: 0,
      markedFailed: 0,
      skippedContended: 0,
      timedOutBudget: false,
      overlapSkipped: true,
      executedAt: new Date().toISOString(),
    });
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
    return await executeRefundRecovery(req);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    return await executeRefundRecovery(req);
  } catch (err) {
    return handleApiError(err);
  }
}
