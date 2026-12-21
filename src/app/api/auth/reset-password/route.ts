import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { issueEmailOtp, verifyEmailOtp } from '@/lib/auth/otp';
import { recordAuditLog } from '@/lib/domain/audit';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'unknown';
    if (!(await checkRequestRateLimit(req, 'password-reset', 20, 60_000)).allowed) {
      return NextResponse.json({ error: 'Too many requests. Please wait a minute.' }, { status: 429 });
    }

    const body = await req.json();
    const db = await getDb();
    const email = String(body.email || '').trim().toLowerCase();

    // Step 1 (or Resend): Request 6-digit password reset OTP
    if (body.action === 'request' || body.action === 'resend' || (!body.code && !body.newPassword)) {
      if (!email) {
        return NextResponse.json({ error: 'Email address is required.' }, { status: 400 });
      }

      const user = (await db
        .prepare(`SELECT id, email, full_name, is_active FROM users WHERE LOWER(email) = ?`)
        .get(email)) as { id: string; email: string; full_name: string; is_active: number } | undefined;

      if (user && user.is_active) {
        await issueEmailOtp(db, {
          userId: user.id,
          email: user.email,
          fullName: user.full_name,
          purpose: 'reset_password',
        });
      }

      // Never leak whether an account exists for that email
      return NextResponse.json({
        ok: true,
        cooldownSeconds: 60,
        message: 'If an account exists with that email, a 6-digit verification code has been sent.',
      });
    }

    // Step 2: Verify 6-digit OTP + update password + revoke active sessions
    const code = String(body.code || body.token || '').trim();
    const newPassword = String(body.newPassword || '');
    const confirmPassword = body.confirmPassword !== undefined ? String(body.confirmPassword) : newPassword;

    if (!email || !code || newPassword.length < 6) {
      return NextResponse.json(
        { error: 'Email, 6-digit verification code, and new password (min 6 characters) are required.' },
        { status: 400 }
      );
    }

    if (newPassword !== confirmPassword) {
      return NextResponse.json({ error: 'New password and confirmation password do not match.' }, { status: 400 });
    }

    const verified = await verifyEmailOtp(db, {
      email,
      purpose: 'reset_password',
      code,
    });

    const now = nowIso();
    const newHash = hashPassword(newPassword);
    await db
      .prepare(
        `UPDATE users
         SET password_hash = ?, email_verified = 1, email_verified_at = COALESCE(email_verified_at, ?), updated_at = ?
         WHERE id = ?`
      )
      .run(newHash, now, now, verified.userId);

    // Revoke all existing sessions cleanly
    await db
      .prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
      .run(now, verified.userId);

    const emp = (await db.prepare(`SELECT business_id FROM employees WHERE user_id = ? LIMIT 1`).get(verified.userId)) as
      | { business_id: string }
      | undefined;

    await recordAuditLog(db, {
      businessId: emp?.business_id ?? null,
      actorUserId: verified.userId,
      actorName: email,
      action: 'password_reset_otp_completed',
      entityType: 'user',
      entityId: verified.userId,
      ipAddress: ip,
    });

    return NextResponse.json({
      ok: true,
      message: 'Password updated successfully. You can now sign in with your new password.',
    });
  } catch (err) {
    return handleApiError(err);
  }
}
