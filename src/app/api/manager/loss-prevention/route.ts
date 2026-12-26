import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  buildSqlBranchFilter,
  getAuthorizedBranchIds,
  requireManagementSession,
  requirePermission,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { SAAS_FEATURES } from '@/lib/saas/plans';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.LOSS_PREVENTION_MANAGE);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const { alerts, auditLogs } = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view loss prevention alerts', { tx });
      const fLpa = buildSqlBranchFilter('lpa.branch_id', scope);
      const fAl = buildSqlBranchFilter('al.branch_id', scope);
      const alertRows = await tx
        .prepare(
          `SELECT lpa.*, u.full_name AS employee_name, d.name AS department_name, b.name AS branch_name
           FROM loss_prevention_alerts lpa
           LEFT JOIN users u ON u.id = lpa.employee_user_id
           LEFT JOIN departments d ON d.id = lpa.department_id
           LEFT JOIN branches b ON b.id = lpa.branch_id
           WHERE lpa.business_id = ? ${fLpa.clause}
           ORDER BY
             CASE lpa.risk_level WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
             lpa.created_at DESC
           LIMIT 150`
        )
        .all(session.businessId, ...fLpa.args);

      const logRows = await tx
        .prepare(
          `SELECT al.*, d.name AS department_name, b.name AS branch_name
           FROM audit_logs al
           LEFT JOIN departments d ON d.id = al.department_id
           LEFT JOIN branches b ON b.id = al.branch_id
           WHERE al.business_id = ? ${fAl.clause}
           ORDER BY al.created_at DESC LIMIT 200`
        )
        .all(session.businessId, ...fAl.args);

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

    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const alertId = String(body.alertId || '');
    const status = String(body.investigationStatus || 'investigating');
    const notes = String(body.resolutionNotes || '');

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId, { feature: SAAS_FEATURES.AUDIT_LOGS });
      const existing = (await tx
        .prepare(`SELECT * FROM loss_prevention_alerts WHERE id = ? AND business_id = ?`)
        .get(alertId, session.businessId)) as Record<string, unknown> | undefined;

      if (!existing) {
        return { notFound: true as const };
      }
      if (existing.branch_id) {
        await assertBranchAccessOrAlert(session, String(existing.branch_id), 'update loss prevention alert', { tx });
      } else if (getAuthorizedBranchIds(session) !== 'ALL') {
        return { forbiddenCompanyWide: true as const };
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

      return { notFound: false as const, forbiddenCompanyWide: false as const };
    });

    if ('forbiddenCompanyWide' in result && result.forbiddenCompanyWide) {
      return NextResponse.json(
        { error: 'Company-wide loss prevention alerts require company-wide management authority' },
        { status: 403 }
      );
    }
    if (result.notFound) {
      return NextResponse.json({ error: 'Alert not found' }, { status: 404 });
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
