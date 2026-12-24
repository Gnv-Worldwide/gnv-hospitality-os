import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { SAAS_FEATURES } from '@/lib/saas/plans';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const args = branchId ? [session.businessId, branchId] : [session.businessId];
    await getDb();
    const { alerts, auditLogs } = await withTenantTransaction(session.businessId, async (tx) => {
      const alertRows = await tx
        .prepare(
          `SELECT lpa.*, u.full_name AS employee_name, d.name AS department_name, b.name AS branch_name
           FROM loss_prevention_alerts lpa
           LEFT JOIN users u ON u.id = lpa.employee_user_id
           LEFT JOIN departments d ON d.id = lpa.department_id
           LEFT JOIN branches b ON b.id = lpa.branch_id
           WHERE lpa.business_id = ? ${branchId ? 'AND lpa.branch_id = ?' : ''}
           ORDER BY
             CASE lpa.risk_level WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
             lpa.created_at DESC
           LIMIT 150`
        )
        .all(...args);

      const logRows = await tx
        .prepare(
          `SELECT al.*, d.name AS department_name, b.name AS branch_name
           FROM audit_logs al
           LEFT JOIN departments d ON d.id = al.department_id
           LEFT JOIN branches b ON b.id = al.branch_id
           WHERE al.business_id = ? ${branchId ? 'AND al.branch_id = ?' : ''}
           ORDER BY al.created_at DESC LIMIT 200`
        )
        .all(...args);

      return { alerts: alertRows, auditLogs: logRows };
    });

    return NextResponse.json({ alerts, auditLogs });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.LOSS_PREVENTION_MANAGE);

    const body = await req.json();
    const alertId = String(body.alertId || '');
    const status = String(body.investigationStatus || 'investigating');
    const notes = String(body.resolutionNotes || '');

    await getDb();
    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId, { feature: SAAS_FEATURES.AUDIT_LOGS });
      const existing = (await tx
        .prepare(`SELECT * FROM loss_prevention_alerts WHERE id = ? AND business_id = ?`)
        .get(alertId, session.businessId)) as Record<string, unknown> | undefined;

      if (!existing) {
        return { notFound: true as const };
      }

      await tx
        .prepare(
          `UPDATE loss_prevention_alerts
           SET investigation_status = ?, resolution_notes = ?, reviewed_by_user_id = ?, updated_at = datetime('now')
           WHERE id = ? AND business_id = ?`
        )
        .run(status, notes, session.userId, alertId, session.businessId);

      await recordAuditLog(tx, {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'loss_prevention_alert_updated',
        entityType: 'loss_prevention_alert',
        entityId: alertId,
        previousValue: { investigationStatus: existing.investigation_status },
        newValue: { investigationStatus: status, resolutionNotes: notes },
      });

      return { notFound: false as const };
    });

    if (result.notFound) {
      return NextResponse.json({ error: 'Alert not found' }, { status: 404 });
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
