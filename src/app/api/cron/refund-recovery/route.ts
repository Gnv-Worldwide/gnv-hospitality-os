import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { recordAuditLog } from '@/lib/domain/audit';
import { recoverStaleRefundOperations } from '@/lib/domain/refund-recovery';
import { handleApiError } from '@/lib/utils/format';

/**
 * Dedicated protected refund reconciliation & stale lock recovery cron endpoint.
 *
 * Scheduling guidance:
 * - Vercel Pro / Enterprise: add `{ "path": "/api/cron/refund-recovery", "schedule": "every 10m (0/10 * * * *)" }` to vercel.json.
 * - Vercel Hobby (daily cron limit): retain daily `/api/cron/closing` in vercel.json and configure an external
 *   scheduler (e.g., GitHub Actions, Upstash QStash, or cron-job.org) to invoke `GET` or `POST /api/cron/refund-recovery`
 *   every 5-10 minutes with header `Authorization: Bearer <CRON_SECRET>`.
 *
 * Bounded in batch size and execution budget (`maxExecutionMs`) and serialized via per-row atomic leases (`FOR UPDATE`)
 * + in-process overlap protection so multiple instances never double-refund or double-decrement balances.
 */
async function executeRefundRecovery(req: NextRequest) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }

  const db = await getDb();
  const { searchParams } = new URL(req.url);
  const limit = Math.max(1, Math.min(50, Number(searchParams.get('limit') || 25)));
  const maxExecutionMs = Math.max(2000, Math.min(45_000, Number(searchParams.get('maxExecutionMs') || 25_000)));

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

  return NextResponse.json({
    ok: true,
    executedBy: auth.mode,
    ...summary,
    executedAt,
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
