import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso, withTenantTransaction } from '@/lib/db/client';
import { notifyCeoWorkforceEvent } from '@/lib/auth/employee-authority';
import { hashPasswordAsync, validateNewPasswordPolicy, validatePrivilegedPasswordPolicy } from '@/lib/auth/crypto';
import { hashOtpCode, issueEmailOtp, verifyEmailOtp } from '@/lib/auth/otp';
import { recordAuditLog } from '@/lib/domain/audit';
import {
  checkRequestRateLimit,
  clearRateLimitBucket,
  getClientIpForAudit,
} from '@/lib/utils/rate-limit';
import { DEFAULT_AUTH_MAX_BODY_BYTES, DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

const GENERIC_RESET_REQUEST_RESPONSE = {
  ok: true,
  cooldownSeconds: 60,
  message: 'If an account exists with that email, a 6-digit verification code has been sent.',
};

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIpForAudit(req);
    const burst = await checkRequestRateLimit(req, 'password-reset', 20, 60_000);
    if (!burst.allowed) {
      return NextResponse.json(
        { error: 'Too many requests. Please wait a minute.' },
        { status: 429, headers: { 'Retry-After': String(Math.max(1, burst.retryAfterSeconds)) } }
      );
    }

    const body = await parseBoundedJson(req, DEFAULT_AUTH_MAX_BODY_BYTES);
    const db = await getDb();
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

    // Step 1 (or Resend): Request 6-digit password reset OTP
    if (body.action === 'request' || body.action === 'resend' || (!body.code && !body.newPassword)) {
      if (!email || email.length > 254) {
        return NextResponse.json({ error: 'Email address is required.' }, { status: 400 });
      }

      const emailReqLimit = await checkRequestRateLimit(req, `reset-otp-req:${email}`, 5, 15 * 60_000, 'global');
      if (!emailReqLimit.allowed) {
        return NextResponse.json(
          { error: 'Too many password reset requests. Please try again later.' },
          { status: 429, headers: { 'Retry-After': String(Math.max(1, emailReqLimit.retryAfterSeconds)) } }
        );
      }

      const user = (await db
        .prepare(`SELECT id, email, full_name, is_active FROM users WHERE LOWER(email) = ?`)
        .get(email)) as { id: string; email: string; full_name: string; is_active: number } | undefined;

      if (user && user.is_active) {
        try {
          const issued = await issueEmailOtp(db, {
            userId: user.id,
            email: user.email,
            fullName: user.full_name,
            purpose: 'reset_password',
          });
          if (issued.deliveryError) {
            console.error('[Reset Password OTP Delivery Error]', { userId: user.id, error: issued.deliveryError });
          }
        } catch (err) {
          if (err instanceof DomainError && err.code === 'OTP_COOLDOWN') {
            console.info('[Reset Password OTP Cooldown Suppressed]', { userId: user.id });
            return NextResponse.json(GENERIC_RESET_REQUEST_RESPONSE);
          }
          throw err;
        }
      } else {
        hashOtpCode('anonymous_placeholder', 'reset_password', '000000');
      }

      // Never leak whether an account exists for that email
      return NextResponse.json(GENERIC_RESET_REQUEST_RESPONSE);
    }

    // Step 2: Verify 6-digit OTP + update password + revoke active sessions
    const code = String(body.code || body.token || '').trim();
    const passwordCheck = validateNewPasswordPolicy(body.newPassword);
    const confirmPassword =
      body.confirmPassword !== undefined ? String(body.confirmPassword) : (typeof body.newPassword === 'string' ? body.newPassword : '');

    if (!email || email.length > 254 || !code) {
      return NextResponse.json(
        { error: 'Email, 6-digit verification code, and new password (6–128 characters) are required.' },
        { status: 400 }
      );
    }
    if (!passwordCheck.valid) {
      return NextResponse.json({ error: passwordCheck.error }, { status: 400 });
    }

    if (passwordCheck.password !== confirmPassword) {
      return NextResponse.json({ error: 'New password and confirmation password do not match.' }, { status: 400 });
    }

    const verified = await verifyEmailOtp(db, {
      email,
      purpose: 'reset_password',
      code,
    });

    const now = nowIso();
    const newHash = await hashPasswordAsync(passwordCheck.password);
    const existingUser = (await db
      .prepare(`SELECT full_name, portal_type, must_change_password FROM users WHERE id = ? LIMIT 1`)
      .get(verified.userId)) as
      | { full_name?: string; portal_type?: string; must_change_password?: number }
      | undefined;
    if (existingUser?.portal_type === 'platform_admin') {
      const privCheck = validatePrivilegedPasswordPolicy(body.newPassword);
      if (!privCheck.valid) {
        return NextResponse.json({ error: privCheck.error }, { status: 400 });
      }
    }
    const wasFirstLogin = Number(existingUser?.must_change_password ?? 0) === 1;

    await db
      .prepare(
        `UPDATE users
         SET password_hash = ?, must_change_password = 0, password_changed_at = ?, email_verified = 1, email_verified_at = COALESCE(email_verified_at, ?), updated_at = ?
         WHERE id = ?`
      )
      .run(newHash, now, now, now, verified.userId);

    // Revoke all existing sessions cleanly
    await db
      .prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
      .run(now, verified.userId);

    // Clear stale failed login counters so legitimate owner can sign in immediately after recovery
    await Promise.all([
      clearRateLimitBucket(req, `login-ip-acct:${email}`, 'ip'),
      clearRateLimitBucket(req, `login-global-acct:${email}`, 'global'),
    ]);

    const emp = (await db
      .prepare(`SELECT id, business_id, branch_id, role FROM employees WHERE user_id = ? LIMIT 1`)
      .get(verified.userId)) as
      | { id: string; business_id: string; branch_id: string; role: string }
      | undefined;

    if (emp?.business_id) {
      await withTenantTransaction(emp.business_id, async (tx) => {
        await tx
          .prepare(`UPDATE employees SET activated_at = COALESCE(activated_at, ?) WHERE id = ? AND business_id = ?`)
          .run(now, emp.id, emp.business_id);
        await recordAuditLog(tx, {
          businessId: emp.business_id,
          branchId: emp.branch_id,
          actorUserId: verified.userId,
          actorName: existingUser?.full_name || email,
          action: 'password_reset_otp_completed',
          entityType: 'user',
          entityId: verified.userId,
          ipAddress: ip,
          newValue: { clearedMustChangePassword: wasFirstLogin },
        });
        if (wasFirstLogin) {
          await notifyCeoWorkforceEvent(tx, {
            businessId: emp.business_id,
            title: 'Employee Account Activated via Recovery',
            message: `${existingUser?.full_name || email} (${emp.role}) completed password recovery and activated their account.`,
            linkUrl: '/ceo',
          });
        }
      });
    } else {
      await recordAuditLog(db, {
        businessId: null,
        actorUserId: verified.userId,
        actorName: existingUser?.full_name || email,
        action: 'password_reset_otp_completed',
        entityType: 'user',
        entityId: verified.userId,
        ipAddress: ip,
        newValue: { clearedMustChangePassword: wasFirstLogin },
      });
    }

    return NextResponse.json({
      ok: true,
      message: 'Password updated successfully. You can now sign in with your new password.',
    });
  } catch (err) {
    return handleApiError(err);
  }
}
