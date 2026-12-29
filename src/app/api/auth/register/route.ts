import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId } from '@/lib/db/client';
import { hashPasswordAsync, validateNewPasswordPolicy, verifyPasswordAsync } from '@/lib/auth/crypto';
import { issueEmailOtp } from '@/lib/auth/otp';
import {
  checkEmailExistsRpc,
  lookupLoginUserByEmailRpc,
  registerCustomerAccountRpc,
} from '@/lib/auth/pg-auth-rpc';
import { createUserSession, SESSION_COOKIE_NAME, sessionCookieOptions } from '@/lib/auth/session';
import { normalizePhone } from '@/lib/domain/customers';
import { isPlaceholderPublicSignupEmail } from '@/lib/auth/identity-validation';
import {
  checkRequestRateLimit,
  clearRateLimitBucket,
  getClientIpForAudit,
  peekRateLimit,
  recordRateLimitFailure,
} from '@/lib/utils/rate-limit';
import { DEFAULT_AUTH_MAX_BODY_BYTES, DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

function buildCustomerOtpPendingPayload(email: string, deliveryFailed = false) {
  const verifyPath = `/verify-email?email=${encodeURIComponent(email)}&next=${encodeURIComponent('/customer')}${
    deliveryFailed ? '&delivery=failed' : ''
  }`;
  return {
    ok: true,
    requiresEmailVerification: true,
    emailVerified: false,
    email,
    cooldownSeconds: deliveryFailed ? 0 : 60,
    ...(deliveryFailed
      ? {
          emailDeliveryWarning:
            'We could not deliver your verification email yet. Please confirm your email address and tap Resend Code.',
        }
      : {}),
    message: 'If this email is eligible for registration, a 6-digit verification code has been sent.',
    redirectTo: verifyPath,
  };
}

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIpForAudit(req);
    const burst = await checkRequestRateLimit(req, 'customer-register', 20, 60_000);
    if (!burst.allowed) {
      return NextResponse.json(
        { error: 'Too many requests', retryAfterSeconds: burst.retryAfterSeconds },
        { status: 429, headers: { 'Retry-After': String(Math.max(1, burst.retryAfterSeconds)) } }
      );
    }

    const body = await parseBoundedJson(req, DEFAULT_AUTH_MAX_BODY_BYTES);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const passwordCheck = validateNewPasswordPolicy(body.password);
    const enforceEmailOtp = process.env.NODE_ENV !== 'test' || body.requireEmailVerification === true;

    if (!email || email.length > 254 || !fullName) {
      return NextResponse.json(
        { error: 'Full name, valid email, and password (6–128 characters) are required.' },
        { status: 400 }
      );
    }
    if (!passwordCheck.valid) {
      return NextResponse.json({ error: passwordCheck.error }, { status: 400 });
    }
    if (
      (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production') &&
      isPlaceholderPublicSignupEmail(email)
    ) {
      return NextResponse.json({ error: 'Please use a valid email address.' }, { status: 400 });
    }

    const db = await getDb();

    if (!enforceEmailOtp) {
      const existing = await checkEmailExistsRpc(db, email);
      if (existing) {
        return NextResponse.json({ error: 'An account with this email already exists.' }, { status: 409 });
      }

      const userId = newId('usr');
      const customerId = newId('cus');
      const passwordHash = await hashPasswordAsync(passwordCheck.password);

      await registerCustomerAccountRpc(db, {
        userId,
        customerId,
        customerRef: newId('CUST'),
        email,
        phone,
        phoneNormalized: normalizePhone(phone),
        passwordHash,
        fullName,
        emailVerified: true,
      });

      const session = await createUserSession({
        userId,
        deviceInfo: req.headers.get('user-agent') || '',
        ipAddress: ip,
      });

      const res = NextResponse.json(
        {
          user: { id: userId, email, fullName, portalType: 'customer', customerId },
          redirectTo: '/customer',
        },
        { status: 201 }
      );
      res.cookies.set(SESSION_COOKIE_NAME, session.signedCookie, sessionCookieOptions(req));
      return res;
    }

    const emailRegLimit = await checkRequestRateLimit(req, `customer-register-email:${email}`, 6, 15 * 60_000, 'global');
    if (!emailRegLimit.allowed) {
      return NextResponse.json(
        {
          error: 'Too many registration verification requests. Please try again later.',
          retryAfterSeconds: emailRegLimit.retryAfterSeconds,
        },
        { status: 429, headers: { 'Retry-After': String(Math.max(1, emailRegLimit.retryAfterSeconds)) } }
      );
    }

    const existingUser = await lookupLoginUserByEmailRpc(db, email);
    if (existingUser) {
      if (
        existingUser.portal_type === 'customer' &&
        existingUser.is_active &&
        Number(existingUser.email_verified ?? 1) === 0
      ) {
        const ipAcctKey = `login-ip-acct:${email}`;
        const globalAcctKey = `login-global-acct:${email}`;
        const [ipPeek, globalPeek] = await Promise.all([
          peekRateLimit(req, ipAcctKey, 5, 15 * 60_000, 'ip'),
          peekRateLimit(req, globalAcctKey, 10, 15 * 60_000, 'global'),
        ]);
        if (ipPeek.allowed && globalPeek.allowed) {
          const passwordMatches = await verifyPasswordAsync(
            passwordCheck.password,
            String(existingUser.password_hash || '')
          );
          if (passwordMatches) {
            await Promise.all([
              clearRateLimitBucket(req, ipAcctKey, 'ip'),
              clearRateLimitBucket(req, globalAcctKey, 'global'),
            ]);
            let deliveryFailed = false;
            try {
              const issued = await issueEmailOtp(db, {
                userId: existingUser.id,
                email: existingUser.email,
                fullName: existingUser.full_name,
                purpose: 'verify_email',
              });
              if (issued.deliveryError) {
                deliveryFailed = true;
                console.error('[Customer Register OTP Resume Delivery Error]', { reason: issued.deliveryError });
              }
            } catch (err) {
              if (!(err instanceof DomainError && err.code === 'OTP_COOLDOWN')) {
                throw err;
              }
            }
            return NextResponse.json(buildCustomerOtpPendingPayload(email, deliveryFailed), { status: 201 });
          }
          await Promise.all([
            recordRateLimitFailure(req, ipAcctKey, 5, 15 * 60_000, 'ip'),
            recordRateLimitFailure(req, globalAcctKey, 10, 15 * 60_000, 'global'),
          ]);
        }
      } else {
        // Equalize CPU work to prevent email-existence timing leaks
        await hashPasswordAsync(passwordCheck.password);
      }

      // Never create duplicate accounts or reveal whether an account already exists
      return NextResponse.json(buildCustomerOtpPendingPayload(email, false), { status: 201 });
    }

    const userId = newId('usr');
    const customerId = newId('cus');
    const passwordHash = await hashPasswordAsync(passwordCheck.password);

    await registerCustomerAccountRpc(db, {
      userId,
      customerId,
      customerRef: newId('CUST'),
      email,
      phone,
      phoneNormalized: normalizePhone(phone),
      passwordHash,
      fullName,
      emailVerified: false,
    });

    let deliveryFailed = false;
    try {
      const issued = await issueEmailOtp(db, {
        userId,
        email,
        fullName,
        purpose: 'verify_email',
        bypassCooldown: true,
      });
      if (issued.deliveryError) {
        deliveryFailed = true;
        console.error('[Customer Register OTP Delivery Error]', {
          channel: issued.deliveryChannel,
          reason: issued.deliveryError,
        });
      }
    } catch (err) {
      deliveryFailed = true;
      console.error('[Customer Register OTP Exception]', {
        errorType: err instanceof Error ? err.name : 'UnknownError',
      });
    }

    return NextResponse.json(buildCustomerOtpPendingPayload(email, deliveryFailed), { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
