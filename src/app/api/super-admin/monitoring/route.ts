import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { executeMonitoredCronJob } from '@/lib/domain/cron-runner';
import {
  createOrUpdatePlatformIncident,
  getSanitizedPlatformMonitoringOverview,
  recordHealthSnapshotAndEvaluateAlerts,
  updatePlatformAlertStatus,
} from '@/lib/domain/platform-monitoring';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();

    const load = async (exec: typeof db) => {
      await requirePlatformPermission(
        rawSession,
        [PLATFORM_PERMISSIONS.PLATFORM_HEALTH_VIEW, PLATFORM_PERMISSIONS.MONITORING_MANAGE],
        { db: exec }
      );
      return getSanitizedPlatformMonitoringOverview(exec);
    };

    const payload =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(rawSession.userId, load) : await load(db);
    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const body = await parseBoundedJson<Record<string, unknown>>(req, 32 * 1024);
    const action = String(body.action || '').trim();

    const run = async (exec: typeof db) => {
      const { session: admin } = await requirePlatformPermission(
        rawSession,
        PLATFORM_PERMISSIONS.MONITORING_MANAGE,
        { db: exec }
      );

      if (action === 'record_snapshot') {
        return recordHealthSnapshotAndEvaluateAlerts(exec, {
          userId: admin.userId,
          fullName: admin.fullName,
        });
      }

      if (action === 'create_incident' || action === 'update_incident') {
        return createOrUpdatePlatformIncident(exec, {
          action: action === 'create_incident' ? 'create' : 'update',
          incidentId: body.incidentId ? String(body.incidentId) : undefined,
          category: body.category ? String(body.category) : undefined,
          severity: body.severity ? String(body.severity) : undefined,
          title: body.title ? String(body.title) : undefined,
          description: body.description ? String(body.description) : undefined,
          affectedSubsystems: Array.isArray(body.affectedSubsystems) ? body.affectedSubsystems.map(String) : undefined,
          status: body.status ? String(body.status) : undefined,
          assignedTeam: body.assignedTeam ? String(body.assignedTeam) : undefined,
          resolutionSummary: body.resolutionSummary ? String(body.resolutionSummary) : undefined,
          actorUserId: admin.userId,
          actorName: admin.fullName,
        });
      }

      if (action === 'update_alert') {
        const status = ['acknowledged', 'resolved', 'dismissed'].includes(String(body.status || ''))
          ? (String(body.status) as 'acknowledged' | 'resolved' | 'dismissed')
          : 'acknowledged';
        return updatePlatformAlertStatus(exec, {
          alertId: String(body.alertId || ''),
          status,
          resolutionNotes: body.resolutionNotes ? String(body.resolutionNotes) : undefined,
          actorUserId: admin.userId,
          actorName: admin.fullName,
        });
      }

      if (action === 'retry_cron_job') {
        const jobKey = String(body.jobKey || '').trim();
        const allowedKeys = new Set([
          'subscriptions',
          'emails',
          'refund-recovery',
          'closing',
          'menus',
          'orders-escalation',
          'retention',
          'birthdays',
        ]);
        if (!allowedKeys.has(jobKey)) {
          return { errorStatus: 400, error: 'Unsupported cron jobKey.' };
        }
        return executeMonitoredCronJob(exec, {
          jobKey,
          triggerSource: 'manual',
          run: async () => {
            if (jobKey === 'subscriptions') {
              const { runScheduledMaintenance } = await import('@/lib/saas/maintenance');
              const s = await runScheduledMaintenance(exec);
              return { itemsProcessed: s.lifecycle?.checked || 0, details: s };
            }
            if (jobKey === 'emails') {
              const { runEmailCentreSweep } = await import('@/lib/email/centre');
              const s = await runEmailCentreSweep(exec);
              return { itemsProcessed: s.campaignsTriggered + s.retriedCount, itemsFailed: s.failed, details: s };
            }
            if (jobKey === 'menus') {
              const { runMenuPublishingSweep } = await import('@/lib/menu/scheduler');
              const s = await runMenuPublishingSweep(exec);
              return { itemsProcessed: s.published, itemsFailed: s.failed, details: s };
            }
            if (jobKey === 'orders-escalation') {
              const { runDepartmentOrderEscalationSweep } = await import('@/lib/domain/order-workflow');
              const c = await runDepartmentOrderEscalationSweep(exec);
              return { itemsProcessed: c, details: { escalatedCount: c } };
            }
            if (jobKey === 'refund-recovery') {
              const { recoverStaleRefundOperations } = await import('@/lib/domain/refund-recovery');
              const s = await recoverStaleRefundOperations(exec, { includePendingReconciliation: true, limit: 25, maxExecutionMs: 20_000 });
              return { itemsProcessed: Number(s.recoveredCompleted || 0), itemsFailed: Number(s.markedFailed || 0), details: s };
            }
            if (jobKey === 'closing') {
              const { runAutoShiftClosingSweep } = await import('@/lib/domain/shifts');
              const c = await runAutoShiftClosingSweep(exec);
              return { itemsProcessed: c, details: { closedShiftsCount: c } };
            }
            if (jobKey === 'birthdays') {
              const { runCeoBirthdayGreetingSweep } = await import('@/lib/domain/ceo-birthdays');
              const b = await runCeoBirthdayGreetingSweep(exec, { bypassTimeWindowCheck: true });
              return {
                itemsProcessed: b.sentCount,
                itemsFailed: b.failedCount,
                tenantsAffected: b.eligibleCount,
                partialFailure: b.failedCount > 0,
                details: { birthdaySweep: b },
              };
            }
            const { purgeExpiredGuestIdDocuments } = await import('@/lib/domain/guest-registration');
            const s = await purgeExpiredGuestIdDocuments(exec);
            return { itemsProcessed: s.purgedCount, itemsFailed: s.failedCount, details: s };
          },
        });
      }

      return { errorStatus: 400, error: 'Unknown monitoring action.' };
    };

    const res =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(rawSession.userId, run) : await run(db);
    if (res && typeof res === 'object' && 'errorStatus' in res) {
      return NextResponse.json({ error: (res as { error: string }).error }, { status: Number((res as { errorStatus: number }).errorStatus) });
    }
    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}
