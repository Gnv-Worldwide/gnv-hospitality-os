import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { requireCeoSession, requireSession } from '@/lib/auth/session';
import { computeExecutiveMetrics } from '@/lib/domain/accounting';
import { listBranchesWithSummary } from '@/lib/domain/branches';
import {
  getBusinessSubscriptionSummary,
  getBusinessWorkforceSummary,
} from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

/**
 * CEO-exclusive Command Portal overview endpoint.
 * Strictly requires verified Business Owner / CEO authority (`portal_type='ceo'`,
 * `role='ceo'`, and `businesses.owner_user_id` match).
 */
export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const session = await requireCeoSession(rawSession, db);

    const business = await db
      .prepare(
        `SELECT b.*, bp.logo_url, bp.cover_url, bp.brand_primary_color, bp.brand_accent_color,
                u.email AS owner_email, u.full_name AS owner_name
         FROM businesses b
         LEFT JOIN business_profiles bp ON bp.business_id = b.id
         LEFT JOIN users u ON u.id = b.owner_user_id
         WHERE b.id = ?`
      )
      .get(session.businessId);

    const [
      workforceSummary,
      subscriptionSummary,
      branchesData,
      departments,
      metrics,
      alerts,
      pendingApprovalsRow,
      pendingMaintenanceRow,
      recentAuditLogs,
      workforceActivity,
      workforceNotifications,
      pendingTransfer,
    ] = await Promise.all([
      getBusinessWorkforceSummary(db, session.businessId),
      getBusinessSubscriptionSummary(db, session.businessId),
      listBranchesWithSummary(db, session),
      db
        .prepare(
          `SELECT d.*, br.name AS branch_name,
                  (SELECT COUNT(*) FROM employees e
                   JOIN businesses bx ON bx.id = e.business_id
                   LEFT JOIN users ux ON ux.id = e.user_id
                   WHERE e.department_id = d.id AND e.status = 'active'
                     AND NOT (bx.owner_user_id IS NOT NULL AND e.user_id = bx.owner_user_id AND e.role = 'ceo' AND COALESCE(ux.portal_type, '') = 'ceo')
                  ) AS staff_count
           FROM departments d
           JOIN branches br ON br.id = d.branch_id
           WHERE d.business_id = ?
           ORDER BY br.name ASC, d.name ASC`
        )
        .all(session.businessId),
      computeExecutiveMetrics(db, session.businessId),
      db
        .prepare(
          `SELECT * FROM loss_prevention_alerts
           WHERE business_id = ? AND investigation_status IN ('open', 'investigating')
           ORDER BY created_at DESC LIMIT 20`
        )
        .all(session.businessId),
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM approval_requests WHERE business_id = ? AND status = 'pending'`)
        .get(session.businessId) as Promise<{ cnt: number } | undefined>,
      withTenantTransaction(session.businessId, (tx) =>
        tx
          .prepare(
            `SELECT COUNT(*) AS total_pending,
                    SUM(CASE WHEN COALESCE(urgency, priority) = 'critical' THEN 1 ELSE 0 END) AS critical_pending
             FROM maintenance_requests
             WHERE business_id = ?
               AND approval_status IN ('pending_ceo_approval', 'info_requested', 'budget_revision_requested')`
          )
          .get(session.businessId)
      ) as Promise<{ total_pending: number; critical_pending: number } | undefined>,
      withTenantTransaction(session.businessId, (tx) =>
        tx
          .prepare(`SELECT * FROM audit_logs WHERE business_id = ? ORDER BY created_at DESC LIMIT 25`)
          .all(session.businessId)
      ),
      withTenantTransaction(session.businessId, (tx) =>
        tx
          .prepare(
            `SELECT a.*, br.name AS branch_name
             FROM audit_logs a
             LEFT JOIN branches br ON br.id = a.branch_id
             WHERE a.business_id = ?
               AND (a.entity_type IN ('employee', 'employee_invitation', 'ownership_transfer', 'user')
                    OR a.action LIKE 'employee_%'
                    OR a.action LIKE 'password_%')
             ORDER BY a.created_at DESC
             LIMIT 30`
          )
          .all(session.businessId)
      ),
      withTenantTransaction(session.businessId, (tx) =>
        tx
          .prepare(
            `SELECT id, category, title, message, link_url, is_read, created_at
             FROM notifications
             WHERE business_id = ? AND recipient_user_id = ? AND category = 'workforce'
             ORDER BY created_at DESC
             LIMIT 20`
          )
          .all(session.businessId, session.userId)
      ),
      withTenantTransaction(session.businessId, (tx) =>
        tx
          .prepare(
            `SELECT ot.id, ot.from_user_id, ot.to_user_id, ot.to_employee_id, ot.status, ot.reason,
                    ot.expires_at, ot.created_at, u.full_name AS target_name, u.email AS target_email
             FROM ownership_transfers ot
             JOIN users u ON u.id = ot.to_user_id
             WHERE ot.business_id = ? AND ot.status = 'pending_acceptance'
             ORDER BY ot.created_at DESC LIMIT 1`
          )
          .get(session.businessId)
      ),
    ]);

    return NextResponse.json({
      business,
      workforceSummary,
      subscriptionSummary,
      branches: branchesData.branches,
      branchOverview: branchesData.overview,
      departments,
      metrics,
      alerts: alerts.slice(0, 15),
      pendingApprovalsCount: Number(pendingApprovalsRow?.cnt || 0),
      pendingMaintenanceCount: Number(pendingMaintenanceRow?.total_pending || 0),
      criticalMaintenanceCount: Number(pendingMaintenanceRow?.critical_pending || 0),
      recentAuditLogs,
      workforceActivity,
      workforceNotifications,
      pendingOwnershipTransfer: pendingTransfer || null,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
