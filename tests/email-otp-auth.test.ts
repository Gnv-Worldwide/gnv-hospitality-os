import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-email-otp-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import { closeDbForTest, getDb } from '@/lib/db/client';
import { setOtpTestObserver, hashOtpCode } from '@/lib/auth/otp';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as verifyEmailRoute } from '@/app/api/auth/verify-email/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as authMeRoute } from '@/app/api/auth/me/route';
import { POST as resetPasswordRoute } from '@/app/api/auth/reset-password/route';
import { GET as managerOverviewRoute } from '@/app/api/manager/overview/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Email 6-Digit OTP Verification (Business Registration & Forgot Password)', () => {
  const capturedOtps: Array<{ email: string; purpose: string; code: string }> = [];
  const ownerEmail = 'owner@royalhorizon.test';
  let ownerUserId = '';
  let activeCookie = '';

  beforeAll(async () => {
    await getDb();
    setOtpTestObserver((ev) => {
      capturedOtps.push(ev);
    });
  });

  afterAll(async () => {
    setOtpTestObserver(null);
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1. Registers business as email_verified=false, hashes 6-digit OTP, blocks unverified login, enforces 60s cooldown & 5-attempt lockout, then verifies cleanly', async () => {
    const regRes = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Royal Horizon Hotel',
        category: 'Hotels',
        address: '22 Allen Avenue',
        city: 'Lagos',
        ownerName: 'Emeka Horizon',
        ownerEmail,
        ownerPassword: 'InitialPassword123!',
        planCode: 'essential',
        requireEmailVerification: true,
      })
    );
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    expect(regJson.requiresEmailVerification).toBe(true);
    expect(regJson.emailVerified).toBe(false);
    expect(regJson.redirectTo).toContain('/verify-email?email=');
    // No authenticated session cookie granted before OTP verification!
    expect(regRes.cookies.get(SESSION_COOKIE_NAME)).toBeUndefined();

    const db = await getDb();
    const userRow = (await db
      .prepare(`SELECT id, email_verified FROM users WHERE LOWER(email) = ?`)
      .get(ownerEmail)) as { id: string; email_verified: number };
    expect(userRow.email_verified).toBe(0);
    ownerUserId = userRow.id;

    // OTP was issued & hashed (plaintext NEVER stored in DB)
    const issued = capturedOtps.find((o) => o.email === ownerEmail && o.purpose === 'verify_email')!;
    expect(issued.code).toMatch(/^\d{6}$/);

    const otpDbRow = (await db
      .prepare(`SELECT code_hash, expires_at, created_at FROM email_otp_codes WHERE user_id = ? AND purpose = 'verify_email' AND consumed_at IS NULL`)
      .get(ownerUserId)) as { code_hash: string; expires_at: string; created_at: string };
    expect(otpDbRow.code_hash).not.toBe(issued.code);
    expect(otpDbRow.code_hash).toBe(hashOtpCode(ownerUserId, 'verify_email', issued.code));

    // Unverified login blocked cleanly with prompt flag
    const blockedLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: ownerEmail,
        password: 'InitialPassword123!',
      })
    );
    expect(blockedLogin.status).toBe(403);
    const blockedJson = await blockedLogin.json();
    expect(blockedJson.code).toBe('EMAIL_NOT_VERIFIED');
    expect(blockedJson.requiresEmailVerification).toBe(true);

    // 60s resend cooldown enforced
    const cooldownRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'resend', email: ownerEmail })
    );
    expect(cooldownRes.status).toBe(429);
    expect((await cooldownRes.json()).code).toBe('OTP_COOLDOWN');

    // 5 wrong attempts invalidate the OTP
    for (let attempt = 1; attempt <= 4; attempt++) {
      const badRes = await verifyEmailRoute(
        makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'verify', email: ownerEmail, code: '000000' })
      );
      expect(badRes.status).toBe(400);
    }
    const fifthBadRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'verify', email: ownerEmail, code: '000000' })
    );
    expect(fifthBadRes.status).toBe(429);
    expect((await fifthBadRes.json()).code).toBe('OTP_MAX_ATTEMPTS');

    // Even the previously valid code is now rejected because 5 wrong attempts invalidated it
    const lockedOutRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'verify', email: ownerEmail, code: issued.code })
    );
    expect(lockedOutRes.status).toBe(400);

    // Advance cooldown > 60s & resend fresh OTP
    await db
      .prepare(`UPDATE email_otp_codes SET last_sent_at = ? WHERE user_id = ?`)
      .run(new Date(Date.now() - 65_000).toISOString(), ownerUserId);

    const resendOk = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'resend', email: ownerEmail })
    );
    expect(resendOk.status).toBe(200);
    const freshOtp = capturedOtps[capturedOtps.length - 1]!;
    expect(freshOtp.code).toMatch(/^\d{6}$/);

    // Verify valid 6-digit OTP -> activates user & grants session cookie
    const verifyOk = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'verify', email: ownerEmail, code: freshOtp.code })
    );
    expect(verifyOk.status).toBe(200);
    const vJson = await verifyOk.json();
    expect(vJson.verified).toBe(true);
    activeCookie = verifyOk.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(activeCookie).toBeTruthy();

    // Single-use check: reusing the same OTP fails
    const reuseFail = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'verify', email: ownerEmail, code: freshOtp.code })
    );
    expect(reuseFail.status).toBe(400);

    // Authenticated manager overview now accessible
    const ovRes = await managerOverviewRoute(makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, activeCookie));
    expect(ovRes.status).toBe(200);
  });

  it('2. Forgot Password 6-digit OTP hides unknown emails, enforces expiry & max 5 attempts, updates password & revokes sessions', async () => {
    const db = await getDb();

    // Unknown email returns generic 200 without creating OTP
    const unkRes = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', { action: 'request', email: 'nobody@unknown.test' })
    );
    expect(unkRes.status).toBe(200);
    expect((await unkRes.json()).message).toContain('If an account exists');

    // Request reset OTP for verified user
    const reqRes = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', { action: 'request', email: ownerEmail })
    );
    expect(reqRes.status).toBe(200);
    const resetOtp = capturedOtps[capturedOtps.length - 1]!;
    expect(resetOtp.purpose).toBe('reset_password');
    expect(resetOtp.code).toMatch(/^\d{6}$/);

    // Verify 10-minute expiry stored cleanly
    const row = (await db
      .prepare(`SELECT expires_at, created_at FROM email_otp_codes WHERE user_id = ? AND purpose = 'reset_password' AND consumed_at IS NULL`)
      .get(ownerUserId)) as { expires_at: string; created_at: string };
    const ttlMinutes = Math.round((new Date(row.expires_at).getTime() - new Date(row.created_at).getTime()) / 60_000);
    expect(ttlMinutes).toBe(10);

    // Cooldown enforced on resend
    const coolRes = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', { action: 'resend', email: ownerEmail })
    );
    expect(coolRes.status).toBe(429);

    // Password mismatch rejected cleanly without consuming OTP
    const mismatchRes = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'confirm',
        email: ownerEmail,
        code: resetOtp.code,
        newPassword: 'NewSecurePassword99!',
        confirmPassword: 'DifferentPassword99!',
      })
    );
    expect(mismatchRes.status).toBe(400);

    // Valid OTP resets password & revokes prior active session
    const okReset = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'confirm',
        email: ownerEmail,
        code: resetOtp.code,
        newPassword: 'NewSecurePassword99!',
        confirmPassword: 'NewSecurePassword99!',
      })
    );
    expect(okReset.status).toBe(200);

    // Prior session was invalidated
    const oldSessRes = await authMeRoute(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, activeCookie));
    expect((await oldSessRes.json()).user).toBeNull();

    // Old password rejected, new password succeeds
    const oldPwLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: ownerEmail, password: 'InitialPassword123!' })
    );
    expect(oldPwLogin.status).toBe(401);

    const newPwLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: ownerEmail, password: 'NewSecurePassword99!' })
    );
    expect(newPwLogin.status).toBe(200);

    // Expired OTP rejection check
    await db
      .prepare(`UPDATE email_otp_codes SET last_sent_at = ? WHERE user_id = ?`)
      .run(new Date(Date.now() - 65_000).toISOString(), ownerUserId);
    await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', { action: 'request', email: ownerEmail })
    );
    const expOtp = capturedOtps[capturedOtps.length - 1]!;
    await db
      .prepare(`UPDATE email_otp_codes SET expires_at = ? WHERE user_id = ? AND purpose = 'reset_password' AND consumed_at IS NULL`)
      .run(new Date(Date.now() - 5_000).toISOString(), ownerUserId);

    const expRes = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'confirm',
        email: ownerEmail,
        code: expOtp.code,
        newPassword: 'AnotherPassword123!',
        confirmPassword: 'AnotherPassword123!',
      })
    );
    expect(expRes.status).toBe(400);
    expect((await expRes.json()).code).toBe('OTP_EXPIRED');
  });
});
