import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { isManagementRole } from '@/lib/auth/permissions';
import { requireSession, revokeSessionById } from '@/lib/auth/session';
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
      deviceInfo: string;
      ipAddress: string;
      createdAt: string;
      isCurrent: boolean;
    }> = [];

    if ((session.portalType === 'ceo' || isManagementRole(session.role)) && session.businessId) {
      const teamRows = (await db
        .prepare(
          `SELECT s.id, s.user_id, s.device_info, s.ip_address, s.created_at,
                  u.full_name, u.email, COALESCE(e.role, u.portal_type) AS role
           FROM sessions s
           JOIN users u ON u.id = s.user_id
           LEFT JOIN employees e ON e.user_id = u.id
           WHERE s.business_id = ? AND s.revoked_at IS NULL AND s.expires_at > datetime('now')
           ORDER BY s.created_at DESC LIMIT 50`
        )
        .all(session.businessId)) as Array<Record<string, unknown>>;

      teamSessions = teamRows.map((r) => ({
        id: String(r.id),
        userId: String(r.user_id),
        fullName: String(r.full_name),
        email: String(r.email),
        role: String(r.role || 'staff'),
        deviceInfo: String(r.device_info || 'Staff Device'),
        ipAddress: String(r.ip_address || 'unknown'),
        createdAt: String(r.created_at),
        isCurrent: String(r.id) === session.sessionId,
      }));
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

      await recordAuditLog(db, {
        businessId: session.businessId,
        branchId: session.branchId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'device_sessions_revoked_others',
        entityType: 'session',
        entityId: session.sessionId,
      });

      return NextResponse.json({ ok: true, revokedAllOthers: true });
    }

    const targetSessionId = String(body.sessionId || '');
    if (!targetSessionId) {
      return NextResponse.json({ error: 'sessionId is required' }, { status: 400 });
    }

    const target = (await db
      .prepare(`SELECT id, user_id, business_id FROM sessions WHERE id = ?`)
      .get(targetSessionId)) as { id: string; user_id: string; business_id: string | null } | undefined;

    if (!target) {
      return NextResponse.json({ error: 'Device session not found' }, { status: 404 });
    }

    const canManageBusiness =
      (session.portalType === 'ceo' || isManagementRole(session.role)) &&
      Boolean(session.businessId) &&
      target.business_id === session.businessId;

    if (target.user_id !== session.userId && !canManageBusiness) {
      return NextResponse.json({ error: 'Not authorized to revoke this device session' }, { status: 403 });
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
