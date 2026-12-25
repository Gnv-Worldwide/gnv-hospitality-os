import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import { isCeoAuthority, isManagementRole } from '@/lib/auth/permissions';
import {
  assertBranchAccessOrAlert,
  getAuthorizedBranchIds,
  getTrustedEmployeeAuthority,
  requireSession,
  revokeSessionById,
} from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();

    const myRows = (await db
      .prepare(
        `SELECT id, device_info, ip_address, created_at, expires_at
         FROM sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > datetime('now')
         ORDER BY created_at DESC LIMIT 30`
      )
      .all(session.userId)) as Array<Record<string, unknown>>;

    const mySessions = myRows.map((r) => ({
      id: String(r.id),
      deviceInfo: String(r.device_info || 'Browser / Device'),
      ipAddress: String(r.ip_address || 'unknown'),
      createdAt: String(r.created_at),
      expiresAt: String(r.expires_at),
      isCurrent: String(r.id) === session.sessionId,
    }));

    let teamSessions: Array<{
      id: string;
      userId: string;
      fullName: string;
      email: string;
      role: string;
      branchId: string | null;
      deviceInfo: string;
      ipAddress: string;
      createdAt: string;
      isCurrent: boolean;
    }> = [];

    if ((isCeoAuthority(session) || isManagementRole(session.role)) && session.businessId) {
      let caller = null;
      try {
        caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);
      } catch {
        caller = null;
      }

      if (caller && (caller.isCeo || isManagementRole(caller.role))) {
        const scope = getAuthorizedBranchIds(caller);
        const teamRows = (await db
          .prepare(
            `SELECT s.id, s.user_id, s.branch_id AS session_branch_id, s.device_info, s.ip_address, s.created_at,
                    u.full_name, u.email, u.portal_type,
                    e.role AS emp_role, e.branch_id AS emp_branch_id,
                    b.owner_user_id
             FROM sessions s
             JOIN users u ON u.id = s.user_id
             JOIN businesses b ON b.id = s.business_id
             LEFT JOIN employees e ON e.user_id = u.id AND e.business_id = s.business_id
             WHERE s.business_id = ? AND s.revoked_at IS NULL AND s.expires_at > datetime('now')
             ORDER BY s.created_at DESC LIMIT 100`
          )
          .all(session.businessId)) as Array<Record<string, unknown>>;

        teamSessions = teamRows
          .filter((r) => {
            const targetUserId = String(r.user_id);
            if (targetUserId === session.userId) return true;
            const targetIsOwnerOrCeo =
              (r.owner_user_id && targetUserId === String(r.owner_user_id)) ||
              String(r.portal_type || '') === 'ceo' ||
              String(r.emp_role || '') === 'ceo';
            if (targetIsOwnerOrCeo && !caller!.isCeo) {
              return false;
            }
            if (scope === 'ALL') return true;
            const targetBranchId = r.emp_branch_id
              ? String(r.emp_branch_id)
              : r.session_branch_id
                ? String(r.session_branch_id)
                : '';
            return Boolean(targetBranchId && scope.has(targetBranchId));
          })
          .slice(0, 50)
          .map((r) => ({
            id: String(r.id),
            userId: String(r.user_id),
            fullName: String(r.full_name),
            email: String(r.email),
            role: String(r.emp_role || r.portal_type || 'staff'),
            branchId: r.emp_branch_id
              ? String(r.emp_branch_id)
              : r.session_branch_id
                ? String(r.session_branch_id)
                : null,
            deviceInfo: String(r.device_info || 'Staff Device'),
            ipAddress: String(r.ip_address || 'unknown'),
            createdAt: String(r.created_at),
            isCurrent: String(r.id) === session.sessionId,
          }));
      }
    }

    return NextResponse.json({
      currentSessionId: session.sessionId,
      mySessions,
      teamSessions,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const body = await req.json().catch(() => ({}));
    const db = await getDb();

    if (body.revokeAllOthers) {
      await db
        .prepare(
          `UPDATE sessions SET revoked_at = datetime('now')
           WHERE user_id = ? AND id != ? AND revoked_at IS NULL`
        )
        .run(session.userId, session.sessionId);

      if (session.portalType === 'platform_admin' && db.dialect === 'postgres') {
        await withPlatformAdminTransaction(session.userId, (tx) =>
          recordAuditLog(tx, {
            businessId: null,
            branchId: null,
            actorUserId: session.userId,
            actorName: session.fullName,
            action: 'device_sessions_revoked_others',
            entityType: 'session',
            entityId: session.sessionId,
          })
        );
      } else {
        await recordAuditLog(db, {
          businessId: session.businessId,
          branchId: session.branchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'device_sessions_revoked_others',
          entityType: 'session',
          entityId: session.sessionId,
        });
      }

      return NextResponse.json({ ok: true, revokedAllOthers: true });
    }

    const targetSessionId = String(body.sessionId || '');
    if (!targetSessionId) {
      return NextResponse.json({ error: 'sessionId is required' }, { status: 400 });
    }

    const target = (await db
      .prepare(
        `SELECT s.id, s.user_id, s.business_id, s.branch_id AS session_branch_id,
                u.portal_type, e.role AS emp_role, e.branch_id AS emp_branch_id,
                b.owner_user_id
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         LEFT JOIN businesses b ON b.id = s.business_id
         LEFT JOIN employees e ON e.user_id = s.user_id AND e.business_id = s.business_id
         WHERE s.id = ?`
      )
      .get(targetSessionId)) as
      | {
          id: string;
          user_id: string;
          business_id: string | null;
          session_branch_id: string | null;
          portal_type: string | null;
          emp_role: string | null;
          emp_branch_id: string | null;
          owner_user_id: string | null;
        }
      | undefined;

    if (!target) {
      return NextResponse.json({ error: 'Device session not found' }, { status: 404 });
    }

    if (target.user_id !== session.userId) {
      if (!session.businessId || target.business_id !== session.businessId) {
        return NextResponse.json({ error: 'Not authorized to revoke this device session' }, { status: 403 });
      }
      const caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);
      if (!caller.isCeo && !isManagementRole(caller.role)) {
        return NextResponse.json({ error: 'Not authorized to revoke this device session' }, { status: 403 });
      }

      const targetIsOwnerOrCeo =
        Boolean(target.owner_user_id && target.user_id === String(target.owner_user_id)) ||
        target.portal_type === 'ceo' ||
        target.emp_role === 'ceo';
      if (targetIsOwnerOrCeo && !caller.isCeo) {
        try {
          await withTenantTransaction(session.businessId, async (tx) => {
            await tx
              .prepare(
                `INSERT INTO loss_prevention_alerts
                 (id, business_id, branch_id, department_id, employee_user_id, alert_type, risk_level, explanation)
                 VALUES (?, ?, ?, ?, ?, 'unauthorized_privilege_attempt', 'critical', ?)`
              )
              .run(
                newId('lpa'),
                session.businessId,
                caller.branchId || session.branchId,
                caller.departmentId || session.departmentId,
                session.userId,
                `Restricted manager ${session.fullName} attempted to revoke CEO session ${target.id}.`
              );
          });
        } catch {
          // do not mask 403
        }
        return NextResponse.json({ error: 'Only the verified business CEO can revoke a CEO device session' }, { status: 403 });
      }

      const scope = getAuthorizedBranchIds(caller);
      if (scope !== 'ALL') {
        const targetBranchId = target.emp_branch_id || target.session_branch_id || '';
        if (!targetBranchId) {
          return NextResponse.json({ error: 'Not authorized to revoke sessions without a scoped branch' }, { status: 403 });
        }
        await assertBranchAccessOrAlert(
          {
            ...session,
            portalType: caller.portalType,
            role: caller.role,
            permissions: caller.permissions,
            branchId: caller.branchId,
            delegatedBranchIds: caller.delegatedBranchIds,
          },
          targetBranchId,
          'revoke team device session'
        );
      }
    }

    await revokeSessionById(target.id);

    await recordAuditLog(db, {
      businessId: session.businessId,
      branchId: session.branchId,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'device_session_revoked',
      entityType: 'session',
      entityId: target.id,
      newValue: { targetUserId: target.user_id },
    });

    return NextResponse.json({ ok: true, revokedSessionId: target.id });
  } catch (err) {
    return handleApiError(err);
  }
}
