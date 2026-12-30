import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
  AuthError,
  buildSqlBranchFilter,
  hasPermission,
  requireSession,
  requireTenantStaffSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { isManagementRole, PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

function assertSecurityOrManagementAccess(session: ReturnType<typeof requireTenantStaffSession>): void {
  if (
    session.role === 'security' ||
    isManagementRole(session.role) ||
    hasPermission(session, PERMISSIONS.LOSS_PREVENTION_MANAGE) ||
    hasPermission(session, PERMISSIONS.ROOMS_VIEW)
  ) {
    return;
  }
  throw new AuthError('Security operations authorization required.', 403, 'FORBIDDEN_ROLE');
}

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    assertSecurityOrManagementAccess(session);

    const requestedBranchId = req.nextUrl.searchParams.get('branchId')?.trim() || null;
    const { logs, checkedInGuests, alerts } = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const scope = await resolveScopedBranchFilter(session, requestedBranchId, 'view security logs', { tx });
      const fSec = buildSqlBranchFilter('sl.branch_id', scope);
      const fRes = buildSqlBranchFilter('r.branch_id', scope);
      const fAlert = buildSqlBranchFilter('lpa.branch_id', scope);

      const [secLogs, guests, lpAlerts] = await Promise.all([
        tx
          .prepare(
            `SELECT sl.*, br.name AS branch_name
             FROM security_logs sl
             JOIN branches br ON br.id = sl.branch_id
             WHERE sl.business_id = ? ${fSec.clause}
             ORDER BY sl.created_at DESC LIMIT 80`
          )
          .all(session.businessId, ...fSec.args),
        tx
          .prepare(
            `SELECT r.id, r.booking_ref AS reservation_ref, r.status, r.check_in_date, r.check_out_date,
                    rm.room_number, c.full_name AS guest_name, br.name AS branch_name
             FROM reservations r
             LEFT JOIN rooms rm ON rm.id = r.room_id
             LEFT JOIN customers c ON c.id = r.customer_id
             JOIN branches br ON br.id = r.branch_id
             WHERE r.business_id = ? AND r.status IN ('confirmed', 'checked_in') ${fRes.clause}
             ORDER BY r.check_in_date ASC LIMIT 40`
          )
          .all(session.businessId, ...fRes.args),
        tx
          .prepare(
            `SELECT lpa.id, lpa.alert_type, lpa.risk_level, lpa.explanation, lpa.investigation_status, lpa.created_at,
                    br.name AS branch_name
             FROM loss_prevention_alerts lpa
             LEFT JOIN branches br ON br.id = lpa.branch_id
             WHERE lpa.business_id = ? ${fAlert.clause}
             ORDER BY lpa.created_at DESC LIMIT 20`
          )
          .all(session.businessId, ...fAlert.args),
      ]);
      return { logs: secLogs, checkedInGuests: guests, alerts: lpAlerts };
    });

    return NextResponse.json({ logs, checkedInGuests, alerts });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    assertSecurityOrManagementAccess(session);

    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);
    const branchId = String(body.branchId || session.branchId || '').trim();
    if (!branchId) {
      return NextResponse.json({ error: 'Branch ID is required for security logs.' }, { status: 400 });
    }

    const logType = String(body.logType || 'gate_entry').trim();
    const severity = String(body.severity || 'low').trim();
    const subjectName = String(body.subjectName || '').trim();
    const referenceCode = String(body.referenceCode || '').trim();
    const notes = String(body.notes || '').trim();

    if (!['gate_entry', 'visitor_check', 'patrol', 'incident', 'handover'].includes(logType)) {
      return NextResponse.json({ error: 'Invalid security log type.' }, { status: 400 });
    }
    if (!['low', 'medium', 'high', 'critical'].includes(severity)) {
      return NextResponse.json({ error: 'Invalid severity level.' }, { status: 400 });
    }
    if (!notes) {
      return NextResponse.json({ error: 'Log notes are required.' }, { status: 400 });
    }

    const logId = newId('sec');
    const now = nowIso();
    await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'create routine gate or patrol security logs');
      await assertBranchAccessOrAlert(session, branchId, 'create security log', { tx });
      await assertBranchOperational(tx, session.businessId, branchId, 'security operations');
      await tx
        .prepare(
          `INSERT INTO security_logs
           (id, business_id, branch_id, employee_user_id, officer_name, log_type, severity, subject_name, reference_code, notes, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          logId,
          session.businessId,
          branchId,
          session.userId,
          session.fullName,
          logType,
          severity,
          subjectName,
          referenceCode,
          notes,
          logType === 'incident' ? 'open' : 'resolved',
          now
        );

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: `security_log_${logType}`,
        entityType: 'security_log',
        entityId: logId,
        newValue: { logType, severity, subjectName, referenceCode },
      });
    });

    return NextResponse.json({ id: logId }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    assertSecurityOrManagementAccess(session);

    const body = await parseBoundedJson<Record<string, unknown>>(req, 8 * 1024);
    const id = String(body.id || '').trim();
    const status = String(body.status || 'resolved').trim();
    if (!id || !['open', 'resolved'].includes(status)) {
      return NextResponse.json({ error: 'Valid security log ID and status are required.' }, { status: 400 });
    }

    await withTenantTransaction(session.businessId, async (tx) => {
      const existing = (await tx
        .prepare(`SELECT id, branch_id FROM security_logs WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(id, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!existing) {
        throw new AuthError('Security log not found.', 404, 'NOT_FOUND');
      }
      await assertBranchAccessOrAlert(session, existing.branch_id, 'resolve security log', { tx });

      await tx
        .prepare(
          `UPDATE security_logs
           SET status = ?, resolved_by_user_id = ?, resolved_at = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(
          status,
          status === 'resolved' ? session.userId : null,
          status === 'resolved' ? nowIso() : null,
          id,
          session.businessId
        );
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
