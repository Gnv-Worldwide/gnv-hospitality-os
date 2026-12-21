import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso } from '@/lib/db/client';
import { issueEmailOtp, verifyEmailOtp } from '@/lib/auth/otp';
import { createUserSession, SESSION_COOKIE_NAME, sessionCookieOptions } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { syncBusinessEmailDirectory } from '@/lib/email/centre';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'unknown';
    if (!(await checkRequestRateLimit(req, 'verify-email', 25, 60_000)).allowed) {
      return NextResponse.json({ error: 'Too many requests. Please try again in a minute.' }, { status: 429 });
    }

    const body = await req.json();
    const action = String(body.action || (body.code ? 'verify' : 'resend'));
    const email = String(body.email || '').trim().toLowerCase();

    if (!email) {
      return NextResponse.json({ error: 'Email address is required.' }, { status: 400 });
    }

    const db = await getDb();

    if (action === 'resend' || action === 'request') {
      const user = (await db
        .prepare(`SELECT id, email, full_name, email_verified, is_active FROM users WHERE LOWER(email) = ?`)
        .get(email)) as
        | { id: string; email: string; full_name: string; email_verified: number; is_active: number }
        | undefined;

      if (!user || !user.is_active || Number(user.email_verified ?? 1) === 1) {
        return NextResponse.json({
          ok: true,
          cooldownSeconds: 60,
          message: 'If this email needs verification, a 6-digit code has been sent.',
        });
      }

      const issued = await issueEmailOtp(db, {
        userId: user.id,
        email: user.email,
        fullName: user.full_name,
        purpose: 'verify_email',
      });

      return NextResponse.json({
        ok: true,
        cooldownSeconds: issued.cooldownSeconds,
        deliveryChannel: issued.deliveryChannel,
        warning: issued.deliveryError
          ? `Email delivery failed (${issued.deliveryError}). Check SMTP/Resend settings in .env.`
          : undefined,
        message: issued.deliveryError
          ? `OTP generated, but email delivery failed (${issued.deliveryError}).`
          : 'A new 6-digit verification code has been sent to your email.',
      });
    }

    // Verify 6-digit OTP
    const code = String(body.code || '').trim();
    const verified = await verifyEmailOtp(db, {
      email,
      purpose: 'verify_email',
      code,
    });

    const now = nowIso();
    await db
      .prepare(`UPDATE users SET email_verified = 1, email_verified_at = ?, updated_at = ? WHERE id = ?`)
      .run(now, now, verified.userId);

    const userRow = (await db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.portal_type, e.business_id, e.branch_id, e.role,
                s.status AS sub_status
         FROM users u
         LEFT JOIN employees e ON e.user_id = u.id
         LEFT JOIN subscriptions s ON s.business_id = e.business_id
         WHERE u.id = ?
         ORDER BY s.created_at DESC LIMIT 1`
      )
      .get(verified.userId)) as Record<string, unknown> | undefined;

    if (userRow?.business_id) {
      await db
        .prepare(`UPDATE businesses SET registration_stage = 'completed', updated_at = ? WHERE id = ?`)
        .run(now, String(userRow.business_id));
      await syncBusinessEmailDirectory(db, String(userRow.business_id));
      await recordAuditLog(db, {
        businessId: String(userRow.business_id),
        branchId: userRow.branch_id ? String(userRow.branch_id) : null,
        actorUserId: verified.userId,
        actorName: String(userRow.full_name || email),
        action: 'business_email_verified',
        entityType: 'user',
        entityId: verified.userId,
        newValue: { email, verifiedAt: now },
      });
    }

    const session = await createUserSession({
      userId: verified.userId,
      businessId: userRow?.business_id ? String(userRow.business_id) : null,
      branchId: userRow?.branch_id ? String(userRow.branch_id) : null,
      deviceInfo: req.headers.get('user-agent') || '',
      ipAddress: ip,
    });

    const defaultRedirect =
      userRow?.portal_type === 'platform_admin'
        ? '/super-admin'
        : userRow?.portal_type === 'customer'
        ? '/customer'
        : userRow?.sub_status === 'pending_payment'
        ? '/manager?tab=subscription'
        : '/manager';

    const requestedNext = body.next ? String(body.next) : '';
    let safeNext = defaultRedirect;
    if (requestedNext.startsWith('/') && !requestedNext.startsWith('//')) {
      try {
        const destination = new URL(requestedNext, req.nextUrl.origin);
        if (destination.origin === req.nextUrl.origin) {
          safeNext = `${destination.pathname}${destination.search}${destination.hash}`;
        }
      } catch {
        safeNext = defaultRedirect;
      }
    }

    const res = NextResponse.json({
      ok: true,
      verified: true,
      emailVerified: true,
      redirectTo: safeNext,
    });
    res.cookies.set(SESSION_COOKIE_NAME, session.signedCookie, sessionCookieOptions(req));
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
