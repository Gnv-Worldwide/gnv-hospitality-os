import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { executeMonitoredCronJob } from '@/lib/domain/cron-runner';
import { purgeExpiredGuestIdDocuments } from '@/lib/domain/guest-registration';
import { recordAuditLog } from '@/lib/domain/audit';
import { DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

async function executeRetentionPurge(req: NextRequest, requestedBusinessId?: string) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }

  const db = await getDb();
  const businessScope = requestedBusinessId?.trim() || undefined;
  const triggerSource = auth.mode === 'cron_secret' ? 'scheduled' : 'manual';

  const execOutcome = await executeMonitoredCronJob(db, {
    jobKey: 'retention',
    triggerSource,
    run: async () => {
      const result = await purgeExpiredGuestIdDocuments(db, businessScope);

      const writeRetentionAudit = (exec: typeof db) =>
        recordAuditLog(exec, {
          businessId: businessScope || null,
          actorUserId: null,
          actorName: `Retention Cron (${auth.mode})`,
          action: 'guest_id_retention_cron_executed',
          entityType: 'guest_registration',
          entityId: businessScope || 'global',
          newValue: result,
        });
      if (businessScope) {
        await withTenantTransaction(businessScope, writeRetentionAudit);
      } else if (db.dialect === 'postgres') {
        await withPlatformAdminTransaction('gnv_cron_retention', writeRetentionAudit);
      } else {
        await writeRetentionAudit(db);
      }
      return {
        itemsProcessed: result.purgedCount,
        itemsFailed: result.failedCount,
        partialFailure: result.failedCount > 0,
        details: { purgedCount: result.purgedCount, failedCount: result.failedCount },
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

// Supports both Vercel Cron (`GET` with Authorization: Bearer CRON_SECRET) and manual/scheduler `POST`.
export async function GET(req: NextRequest) {
  try {
    const businessId = new URL(req.url).searchParams.get('businessId') || undefined;
    return await executeRetentionPurge(req, businessId);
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
    const businessId = body?.businessId ? String(body.businessId) : undefined;
    return await executeRetentionPurge(req, businessId);
  } catch (err) {
    return handleApiError(err);
  }
}
