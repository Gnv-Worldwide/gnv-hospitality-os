import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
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
