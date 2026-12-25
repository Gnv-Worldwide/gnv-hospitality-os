import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import {
  hashPasswordAsync,
  MAX_VERIFY_PASSWORD_LENGTH,
  validateNewPasswordPolicy,
  validatePrivilegedPasswordPolicy,
  verifyPasswordAsync,
} from '@/lib/auth/crypto';
import { notifyCeoWorkforceEvent } from '@/lib/auth/employee-authority';
import {
  createUserSession,
  requireSession,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from '@/lib/auth/session';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';
import { recordAuditLog } from '@/lib/domain/audit';
import { DEFAULT_AUTH_MAX_BODY_BYTES, handleApiError, parseBoundedJson } from '@/lib/utils/format';
import { checkRequestRateLimit, getClientIpForAudit } from '@/lib/utils/rate-limit';

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req, { allowPasswordChangeRequired: true });
    const ip = getClientIpForAudit(req);

    const rate = await checkRequestRateLimit(
      req,
      `change-password:${session.userId}`,
      10,
      15 * 60_000,
      'ip'
    );
    if (!rate.allowed) {
      return NextResponse.json(
        {
          error: 'Too many password change attempts. Please wait before trying again.',
          code: 'RATE_LIMITED',
          retryAfterSeconds: rate.retryAfterSeconds,
        },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.max(1, rate.retryAfterSeconds)) },
        }
      );
    }

    const body = await parseBoundedJson(req, DEFAULT_AUTH_MAX_BODY_BYTES);
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const newPasswordRaw = typeof body.newPassword === 'string' ? body.newPassword : '';
    const confirmPassword = typeof body.confirmPassword === 'string' ? body.confirmPassword : '';

    if (!currentPassword || currentPassword.length > MAX_VERIFY_PASSWORD_LENGTH) {
      return NextResponse.json(
        { error: 'Current temporary password is required.', code: 'INVALID_CURRENT_PASSWORD' },
        { status: 400 }
      );
    }

    const passwordCheck = validateNewPasswordPolicy(newPasswordRaw);
    if (!passwordCheck.valid) {
      return NextResponse.json({ error: passwordCheck.error, code: 'WEAK_PASSWORD' }, { status: 400 });
    }

    if (confirmPassword !== newPasswordRaw) {
      return NextResponse.json(
        { error: 'New password and confirmation password do not match.', code: 'PASSWORD_MISMATCH' },
        { status: 400 }
      );
    }

    if (session.portalType === 'platform_admin') {
      const privCheck = validatePrivilegedPasswordPolicy(newPasswordRaw);
      if (!privCheck.valid) {
        return NextResponse.json({ error: privCheck.error, code: 'WEAK_PASSWORD' }, { status: 400 });
      }
    }

    const db = await getDb();
    const userRow = (await db
      .prepare(`SELECT id, password_hash, must_change_password, is_active FROM users WHERE id = ? LIMIT 1`)
      .get(session.userId)) as
      | { id: string; password_hash: string; must_change_password: number; is_active: number }
      | undefined;

    if (!userRow || Number(userRow.is_active) !== 1) {
      return NextResponse.json({ error: 'Account is unavailable or inactive.' }, { status: 403 });
    }

    const currentValid = await verifyPasswordAsync(currentPassword, String(userRow.password_hash));
    if (!currentValid) {
      return NextResponse.json(
        { error: 'Current temporary password is incorrect.', code: 'INVALID_CURRENT_PASSWORD' },
        { status: 401 }
      );
    }

    if (currentPassword === passwordCheck.password) {
      return NextResponse.json(
        { error: 'New password must be different from your current temporary password.', code: 'PASSWORD_REUSE_REJECTED' },
        { status: 400 }
      );
    }

    const newHash = await hashPasswordAsync(passwordCheck.password);
    const now = nowIso();
    const wasFirstLogin = Number(userRow.must_change_password ?? 0) === 1;

    await db
      .prepare(
        `UPDATE users
         SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(newHash, now, now, session.userId);

    // Revoke prior sessions including the pre-activation temporary session, then issue a fresh active session.
    await db
      .prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
      .run(now, session.userId);

    const freshSession = await createUserSession({
      userId: session.userId,
      businessId: session.businessId,
      branchId: session.branchId,
      portalType: session.portalType,
      mfaVerifiedAt: session.mfaVerifiedAt ?? null,
      portalScope: session.portalScope,
      deviceInfo: req.headers.get('user-agent') || '',
      ipAddress: ip,
    });

    if (session.businessId) {
      await withTenantTransaction(session.businessId, async (tx) => {
        if (session.employeeId) {
          await tx
            .prepare(
              `UPDATE employees
               SET activated_at = COALESCE(activated_at, ?)
               WHERE user_id = ? AND business_id = ?`
            )
            .run(now, session.userId, session.businessId);
        }

        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: session.branchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: wasFirstLogin ? 'employee_password_activated' : 'user_password_changed',
          entityType: 'user',
          entityId: session.userId,
          ipAddress: ip,
          newValue: {
            employeeId: session.employeeId,
            role: session.role,
            firstLoginActivation: wasFirstLogin,
          },
        });

        if (wasFirstLogin) {
          await notifyCeoWorkforceEvent(tx, {
            businessId: session.businessId!,
            title: 'Employee Account Activated',
            message: `${session.fullName} (${session.role || session.portalType}) changed their temporary password and activated their account.`,
            linkUrl: '/ceo',
          });
        }
      });
    } else if (session.portalType === 'platform_admin') {
      const writePlatformAudit = async (exec: typeof db) =>
        recordAuditLog(exec, {
          businessId: null,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: wasFirstLogin ? 'employee_password_activated' : 'user_password_changed',
          entityType: 'user',
          entityId: session.userId,
          ipAddress: ip,
          newValue: { firstLoginActivation: wasFirstLogin },
        });
      if (db.dialect === 'postgres') {
        await withPlatformAdminTransaction(session.userId, writePlatformAudit);
      } else {
        await writePlatformAudit(db);
      }
    } else {
      await recordAuditLog(db, {
        businessId: null,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: wasFirstLogin ? 'employee_password_activated' : 'user_password_changed',
        entityType: 'user',
        entityId: session.userId,
        ipAddress: ip,
        newValue: { firstLoginActivation: wasFirstLogin },
      });
    }

    const redirectTo = resolveAuthorizedPortalPath({
      portalType: session.portalType,
      platformRole: session.platformRole,
      role: session.role,
      riderId: session.riderId,
      mustChangePassword: false,
    });

    const res = NextResponse.json({
      ok: true,
      requiresPasswordChange: false,
      activated: true,
      redirectTo,
      message: 'Your new password is set and your account is now active.',
    });
    res.cookies.set(SESSION_COOKIE_NAME, freshSession.signedCookie, sessionCookieOptions(req));
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
