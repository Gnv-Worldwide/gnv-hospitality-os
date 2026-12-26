import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso, withPlatformAdminTransaction, withTransaction } from '@/lib/db/client';
import { hashOtpCode, issueEmailOtp, verifyEmailOtp } from '@/lib/auth/otp';
import { lookupUserForOtpRpc } from '@/lib/auth/pg-auth-rpc';
import { createUserSession, SESSION_COOKIE_NAME, sessionCookieOptions } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { syncBusinessEmailDirectory } from '@/lib/email/centre';
import { deliverDeferredSubscriptionNotice } from '@/lib/saas/notifications';
import { activateEligibleSevenDayTrial } from '@/lib/saas/subscriptions';
import { checkRequestRateLimit, getClientIpForAudit } from '@/lib/utils/rate-limit';
import { DEFAULT_AUTH_MAX_BODY_BYTES, DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

const GENERIC_VERIFY_RESEND_RESPONSE = {
  ok: true,
  cooldownSeconds: 60,
  message: 'If this email needs verification, a 6-digit verification code has been sent.',
};

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIpForAudit(req);
    const burst = await checkRequestRateLimit(req, 'verify-email', 25, 60_000);
    if (!burst.allowed) {
      return NextResponse.json(
        { error: 'Too many requests. Please try again in a minute.' },
        { status: 429, headers: { 'Retry-After': String(Math.max(1, burst.retryAfterSeconds)) } }
      );
    }

    const body = await parseBoundedJson(req, DEFAULT_AUTH_MAX_BODY_BYTES);
    const action = String(body.action || (body.code ? 'verify' : 'resend'));
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

    if (!email || email.length > 254) {
      return NextResponse.json({ error: 'Email address is required.' }, { status: 400 });
    }

    const db = await getDb();

    if (action === 'resend' || action === 'request') {
      const emailReqLimit = await checkRequestRateLimit(req, `verify-otp-req:${email}`, 6, 15 * 60_000, 'global');
      if (!emailReqLimit.allowed) {
        return NextResponse.json(
          { error: 'Too many verification code requests. Please try again later.' },
          { status: 429, headers: { 'Retry-After': String(Math.max(1, emailReqLimit.retryAfterSeconds)) } }
        );
      }

      const user = await lookupUserForOtpRpc(db, email);

      if (!user || !user.is_active || Number(user.email_verified ?? 1) === 1) {
        // Constant minimal CPU work without leaking user state
        hashOtpCode('anonymous_placeholder', 'verify_email', '000000');
        return NextResponse.json(GENERIC_VERIFY_RESEND_RESPONSE);
      }

      try {
        const issued = await issueEmailOtp(db, {
          userId: user.id,
          email: user.email,
          fullName: user.full_name,
          purpose: 'verify_email',
        });
        if (issued.deliveryError) {
          console.error('[Verify Email OTP Delivery Error]', { userId: user.id, error: issued.deliveryError });
        }
      } catch (err) {
        if (err instanceof DomainError && err.code === 'OTP_COOLDOWN') {
          // Enforce internal 60s cooldown silently without sending another OTP or leaking account existence
          console.info('[Verify Email OTP Cooldown Suppressed]', { userId: user.id });
          return NextResponse.json(GENERIC_VERIFY_RESEND_RESPONSE);
        }
        throw err;
      }

      return NextResponse.json(GENERIC_VERIFY_RESEND_RESPONSE);
    }

    // Verify 6-digit OTP first (committed outside rollback-able tx so failed attempt counters persist),
    // then atomically mark user verified + activate 7-day trial in a single transaction
    const code = String(body.code || '').trim();
    const verified = await verifyEmailOtp(db, {
      email,
      purpose: 'verify_email',
      code,
    });
    const now = nowIso();

    const runVerifyTx = async (tx: Awaited<ReturnType<typeof getDb>>) => {
      await tx
        .prepare(`UPDATE users SET email_verified = 1, email_verified_at = ?, updated_at = ? WHERE id = ?`)
        .run(now, now, verified.userId);

      const userRow = (await tx
        .prepare(
          `SELECT u.id, u.email, u.full_name, u.phone, u.portal_type, e.business_id, e.branch_id, e.role,
                  s.status AS sub_status, s.is_trial
           FROM users u
           LEFT JOIN employees e ON e.user_id = u.id
           LEFT JOIN subscriptions s ON s.business_id = e.business_id
           WHERE u.id = ?
           ORDER BY s.created_at DESC LIMIT 1`
        )
        .get(verified.userId)) as Record<string, unknown> | undefined;

      let currentSubStatus = userRow?.sub_status ? String(userRow.sub_status) : '';
      let deferredTrialNotice: Awaited<ReturnType<typeof activateEligibleSevenDayTrial>>['deferredNotice'] = null;
      let trialActivated = false;

      if (userRow?.business_id) {
        const bizId = String(userRow.business_id);
        if (tx.dialect === 'postgres') {
          await tx.prepare(`SELECT set_config('app.current_business_id', ?, true)`).get(bizId);
        }
        await tx
          .prepare(`UPDATE businesses SET registration_stage = 'completed', updated_at = ? WHERE id = ?`)
          .run(now, bizId);
        await syncBusinessEmailDirectory(tx, bizId);
        await recordAuditLog(tx, {
          businessId: bizId,
          branchId: userRow.branch_id ? String(userRow.branch_id) : null,
          actorUserId: verified.userId,
          actorName: String(userRow.full_name || email),
          action: 'business_email_verified',
          entityType: 'user',
          entityId: verified.userId,
          newValue: { email, verifiedAt: now },
        });

        const isOwner = userRow.role === 'ceo' || userRow.portal_type === 'ceo';
        if (isOwner && Number(userRow.is_trial || 0) === 1 && currentSubStatus === 'pending_payment') {
          const trialRes = await activateEligibleSevenDayTrial(tx, {
            businessId: bizId,
            ownerUserId: verified.userId,
            actorName: String(userRow.full_name || email),
            ownerEmail: email,
            ownerPhone: userRow.phone ? String(userRow.phone) : undefined,
            deferExternalDispatch: true,
          });
          deferredTrialNotice = trialRes.deferredNotice;
          if (trialRes.activated) {
            currentSubStatus = 'active';
            trialActivated = true;
          } else if (trialRes.blockedForAbuse) {
            currentSubStatus = 'pending_payment';
          }
        }
      }

      return { userRow, currentSubStatus, deferredTrialNotice, trialActivated };
    };

    const txResult =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(verified.userId, runVerifyTx)
        : await withTransaction(runVerifyTx);

    const { userRow, currentSubStatus, deferredTrialNotice, trialActivated } = txResult;

    if (deferredTrialNotice) {
      await deliverDeferredSubscriptionNotice(db, deferredTrialNotice);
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
        : currentSubStatus === 'pending_payment'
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
      trialActivated,
      redirectTo: safeNext,
    });
    res.cookies.set(SESSION_COOKIE_NAME, session.signedCookie, sessionCookieOptions(req));
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
