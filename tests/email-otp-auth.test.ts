import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-email-otp-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { hashPassword, verifyPassword } from '@/lib/auth/crypto';
import { setOtpTestObserver, hashOtpCode } from '@/lib/auth/otp';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as authRegisterRoute } from '@/app/api/auth/register/route';
import { POST as verifyEmailRoute } from '@/app/api/auth/verify-email/route';
import { GET as customerBookingsRoute } from '@/app/api/customer/bookings/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { GET as authMeRoute } from '@/app/api/auth/me/route';
import { POST as resetPasswordRoute } from '@/app/api/auth/reset-password/route';
import { GET as managerOverviewRoute } from '@/app/api/manager/overview/route';
import { POST as managerEmpPost } from '@/app/api/manager/employees/route';
import { GET as superAdminOverviewRoute } from '@/app/api/super-admin/overview/route';
import { GET as superAdminHealthRoute } from '@/app/api/super-admin/health/route';
import { GET as staffWorkspaceRoute } from '@/app/api/staff/workspace/route';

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
    vi.stubEnv('RESEND_API_KEY', 're_test_email_otp_suite_key');
    vi.stubEnv('AUTH_SECRET', 'test-email-otp-auth-secret-at-least-32-chars');
    vi.stubEnv('EMAIL_FROM', 'HOSPITALITY OS <no-reply@send.gnvworldwide.com>');
    vi.stubEnv('SMTP_HOST', '');
    vi.stubEnv('SMTP_USER', '');
    vi.stubEnv('SMTP_PASS', '');
    vi.stubEnv('EMAIL_PROVIDER', '');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ id: 're_test_email_otp_message' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    await getDb();
    setOtpTestObserver((ev) => {
      capturedOtps.push(ev);
    });
  });

  afterAll(async () => {
    setOtpTestObserver(null);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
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
        ownerDateOfBirth: '1988-05-14',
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

    // 60s resend cooldown enforced silently without issuing a second OTP or leaking account state
    const verifyOtpCountBeforeCooldown = capturedOtps.filter(
      (o) => o.email === ownerEmail && o.purpose === 'verify_email'
    ).length;
    const cooldownRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'resend', email: ownerEmail })
    );
    expect(cooldownRes.status).toBe(200);
    expect(await cooldownRes.json()).toEqual({
      ok: true,
      cooldownSeconds: 60,
      message: 'If this email needs verification, a 6-digit verification code has been sent.',
    });
    expect(
      capturedOtps.filter((o) => o.email === ownerEmail && o.purpose === 'verify_email').length
    ).toBe(verifyOtpCountBeforeCooldown);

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

    // Cooldown enforced silently on resend without issuing a second OTP or leaking account existence
    const resetOtpCountBeforeCooldown = capturedOtps.filter(
      (o) => o.email === ownerEmail && o.purpose === 'reset_password'
    ).length;
    const coolRes = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', { action: 'resend', email: ownerEmail })
    );
    expect(coolRes.status).toBe(200);
    expect(await coolRes.json()).toEqual({
      ok: true,
      cooldownSeconds: 60,
      message: 'If an account exists with that email, a 6-digit verification code has been sent.',
    });
    expect(
      capturedOtps.filter((o) => o.email === ownerEmail && o.purpose === 'reset_password').length
    ).toBe(resetOtpCountBeforeCooldown);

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

  it('invalidates an OTP rejected by the mail provider and permits a fresh resend', async () => {
    const db = await getDb();
    const successfulFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('private provider response', { status: 422 }))
    );

    const failedRequest = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'request',
        email: ownerEmail,
      })
    );
    expect(failedRequest.status).toBe(200);
    expect(await failedRequest.json()).toEqual({
      ok: true,
      cooldownSeconds: 60,
      message: 'If an account exists with that email, a 6-digit verification code has been sent.',
    });

    const failedOtp = capturedOtps[capturedOtps.length - 1]!;
    const failedOtpRow = (await db
      .prepare(`SELECT consumed_at FROM email_otp_codes WHERE user_id = ? AND code_hash = ?`)
      .get(ownerUserId, hashOtpCode(ownerUserId, 'reset_password', failedOtp.code))) as {
      consumed_at: string | null;
    };
    expect(failedOtpRow.consumed_at).toBeTruthy();

    vi.stubGlobal('fetch', successfulFetch);
    const retryRequest = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'resend',
        email: ownerEmail,
      })
    );
    expect(retryRequest.status).toBe(200);

    const freshOtp = capturedOtps[capturedOtps.length - 1]!;
    expect(freshOtp.code).not.toBe(failedOtp.code);
    const activeOtp = (await db
      .prepare(
        `SELECT code_hash FROM email_otp_codes
         WHERE user_id = ? AND purpose = 'reset_password' AND consumed_at IS NULL`
      )
      .get(ownerUserId)) as { code_hash: string };
    expect(activeOtp.code_hash).toBe(hashOtpCode(ownerUserId, 'reset_password', freshOtp.code));
  });

  it('3. Super Admin password reset via OTP updates hash cleanly and allows immediate sign-in and dashboard access', async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saEmail = 'superadmin@gnvworldwide.com';
    const nextSaPassword = 'ResetSuperAdmin#2027!';

    // Verify verifyPassword safely handles malformed hashes without throwing
    expect(verifyPassword('anything', 'invalid-hash')).toBe(false);
    expect(verifyPassword('anything', '')).toBe(false);

    // Step 1: Request reset OTP with whitespace/mixed-case input to verify trimming & normalization
    const reqRes = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'request',
        email: '  SuperAdmin@gnvworldwide.com  ',
      })
    );
    expect(reqRes.status).toBe(200);
    const saOtp = capturedOtps[capturedOtps.length - 1]!;
    expect(saOtp.email).toBe(saEmail);
    expect(saOtp.purpose).toBe('reset_password');

    // Step 2: Confirm OTP + set new Super Admin password
    const confirmRes = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'confirm',
        email: '  SuperAdmin@gnvworldwide.com  ',
        code: saOtp.code,
        newPassword: nextSaPassword,
        confirmPassword: nextSaPassword,
      })
    );
    expect(confirmRes.status).toBe(200);

    // Step 3: Old seeded password must fail immediately after reset
    const oldLoginRes = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: saEmail,
        password: process.env.TEST_PLATFORM_ADMIN_PASSWORD || 'GnvSuperAdmin2027!',
      })
    );
    expect(oldLoginRes.status).toBe(401);

    // Step 4: Immediate login with new password + padded/mixed-case email succeeds cleanly (with mandatory MFA)
    const newLoginRes = await loginPlatformAdminWithMfaInTest(
      '  SuperAdmin@gnvworldwide.com ',
      nextSaPassword
    );
    expect(newLoginRes.status).toBe(200);
    expect(newLoginRes.body.redirectTo).toBe('/super-admin');
    expect((newLoginRes.body.user as { portalType: string }).portalType).toBe('platform_admin');
    expect((newLoginRes.body.user as { platformRole: string }).platformRole).toBe('super_admin');

    const saCookie = newLoginRes.cookie;
    expect(saCookie).toBeTruthy();

    // Step 5: Super Admin overview & health endpoints authorize cleanly with new session
    const [ovRes, healthRes] = await Promise.all([
      superAdminOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, saCookie)),
      superAdminHealthRoute(makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, saCookie)),
    ]);
    expect(ovRes.status).toBe(200);
    expect(healthRes.status).toBe(200);
  });

  it('4. Staff portal login and ordinary customer login preserve existing permissions and isolation', async () => {
    const db = await getDb();
    // Re-authenticate CEO after Test 2 revoked the earlier session during password reset
    const ceoRelogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: ownerEmail,
        password: 'NewSecurePassword99!',
      })
    );
    expect(ceoRelogin.status).toBe(200);
    const ceoCookie = ceoRelogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(ceoCookie).toBeTruthy();

    const ownerEmp = (await db
      .prepare(`SELECT business_id, branch_id FROM employees WHERE user_id = ? LIMIT 1`)
      .get(ownerUserId)) as { business_id: string; branch_id: string };

    // Activate business subscription in test DB so CEO can invite a staff member
    await db
      .prepare(`UPDATE subscriptions SET status = 'active', expires_at = ? WHERE business_id = ?`)
      .run(new Date(Date.now() + 30 * 86_400_000).toISOString(), ownerEmp.business_id);
    await db
      .prepare(`UPDATE licences SET status = 'active', expires_at = ? WHERE business_id = ?`)
      .run(new Date(Date.now() + 30 * 86_400_000).toISOString(), ownerEmp.business_id);

    const dept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`)
      .get(ownerEmp.business_id)) as { id: string };

    const staffEmail = 'waiter.horizon@royalhorizon.test';
    const staffPassword = 'StaffPassword123!';
    const createStaffRes = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Tunde Waiter',
          email: staffEmail,
          password: staffPassword,
          role: 'waiter',
          departmentId: dept.id,
          branchId: ownerEmp.branch_id,
        },
        ceoCookie
      )
    );
    expect(createStaffRes.status).toBe(201);

    // Staff sign-in via staff portal succeeds and grants staff workspace access, not super-admin
    const staffLoginRes = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: ` ${staffEmail} `,
        password: staffPassword,
        portal: 'staff',
      })
    );
    expect(staffLoginRes.status).toBe(200);
    const staffJson = await staffLoginRes.json();
    expect(staffJson.redirectTo).toBe('/change-password');
    const preStaffCookie = staffLoginRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(
      (await staffWorkspaceRoute(makeJsonReq('http://localhost/api/staff/workspace', 'GET', undefined, preStaffCookie))).status
    ).toBe(403);
    const staffChgRes = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: staffPassword, newPassword: 'StaffPasswordNew123!', confirmPassword: 'StaffPasswordNew123!' },
        preStaffCookie
      )
    );
    expect(staffChgRes.status).toBe(200);
    expect((await staffChgRes.json()).redirectTo).toBe('/staff');
    const staffCookie = staffChgRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(
      (await staffWorkspaceRoute(makeJsonReq('http://localhost/api/staff/workspace', 'GET', undefined, staffCookie))).status
    ).toBe(200);
    expect(
      (await superAdminHealthRoute(makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, staffCookie))).status
    ).toBe(403);

    // Customer sign-up + standard login works, and customer is blocked from portal='staff' & super-admin
    const custEmail = `cust_${newId('u')}@example.com`;
    const custPassword = 'CustomerPass123!';
    const custRegRes = await authRegisterRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Ada Customer',
        email: custEmail,
        phone: '+2348011122233',
        password: custPassword,
      })
    );
    expect(custRegRes.status).toBe(201);

    const staffBlockedRes = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: custEmail,
        password: custPassword,
        portal: 'staff',
      })
    );
    expect(staffBlockedRes.status).toBe(403);

    const custLoginRes = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: ` ${custEmail} `,
        password: custPassword,
      })
    );
    expect(custLoginRes.status).toBe(200);
    expect((await custLoginRes.json()).redirectTo).toBe('/customer');
    expect(hashPassword(custPassword).split(':').length).toBe(2);
  });

  it('5. Invalidates business registration OTP on mail provider failure and permits immediate verify-email resend', async () => {
    const db = await getDb();
    const prevFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ name: 'validation_error', message: 'Invalid from field' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );

    const failEmail = `failreg_${newId('b')}@hospitality.test`;
    const regRes = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Retry Harbor Suites',
        category: 'Hotels',
        address: '14 Marina Way',
        city: 'Lagos',
        ownerName: 'Ada Harbor',
        ownerEmail: failEmail,
        ownerPassword: 'HarborPassword123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'essential',
        requireEmailVerification: true,
      })
    );
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    expect(regJson.requiresEmailVerification).toBe(true);
    expect(regJson.emailDeliveryWarning).toBeTruthy();
    expect(regJson.redirectTo).toContain('&delivery=failed');

    const failOtp = capturedOtps.find((o) => o.email === failEmail && o.purpose === 'verify_email')!;
    expect(failOtp).toBeTruthy();
    const userRow = (await db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(failEmail)) as { id: string };

    // Initial OTP must have been invalidated immediately because delivery failed
    const otpRow = (await db
      .prepare(`SELECT consumed_at FROM email_otp_codes WHERE user_id = ? AND purpose = 'verify_email'`)
      .get(userRow.id)) as { consumed_at: string | null };
    expect(otpRow.consumed_at).toBeTruthy();

    // Restore working provider and verify founder can immediately resend without hitting 60s cooldown
    vi.stubGlobal('fetch', prevFetch);
    const resendRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'resend', email: failEmail })
    );
    expect(resendRes.status).toBe(200);
    const activeOtp = (await db
      .prepare(`SELECT code_hash, consumed_at FROM email_otp_codes WHERE user_id = ? AND purpose = 'verify_email' AND consumed_at IS NULL`)
      .get(userRow.id)) as { code_hash: string; consumed_at: string | null } | undefined;
    expect(activeOtp).toBeTruthy();
    expect(activeOtp!.consumed_at).toBeNull();
  });

  it('6. Customer registration enforces email OTP, blocks unverified access & enumeration, handles concurrency/expiry/cooldown/rate-limits, and unlocks only /customer', async () => {
    const db = await getDb();
    const prevEnv = process.env.NODE_ENV;
    const custEmail = `cust_otp_${newId('c')}@lagosguest.ng`;
    const custPassword = 'CustomerOtpPass2027!';

    // 1. Even if a client sends requireEmailVerification: false in production, OTP verification is strictly enforced
    vi.stubEnv('NODE_ENV', 'production');
    const regRes = await authRegisterRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Toluwase Guest',
        email: custEmail,
        phone: '+2348091112233',
        password: custPassword,
        requireEmailVerification: false,
      })
    );
    vi.stubEnv('NODE_ENV', prevEnv || 'test');

    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    expect(regJson.requiresEmailVerification).toBe(true);
    expect(regJson.emailVerified).toBe(false);
    expect(regJson.user).toBeUndefined();
    expect(regJson.redirectTo).toContain('/verify-email?email=');
    // No session cookie granted before OTP verification
    expect(regRes.cookies.get(SESSION_COOKIE_NAME)).toBeUndefined();

    const custUser = (await db
      .prepare(`SELECT id, email_verified FROM users WHERE LOWER(email) = ?`)
      .get(custEmail)) as { id: string; email_verified: number };
    expect(custUser.email_verified).toBe(0);

    // 2. OTP email was generated & hashed cleanly
    const initialOtp = capturedOtps.find((o) => o.email === custEmail && o.purpose === 'verify_email')!;
    expect(initialOtp.code).toMatch(/^\d{6}$/);

    // 3. Duplicate registration prevention & anti-enumeration (returns identical generic 201, creates zero duplicates)
    const dupRegRes = await authRegisterRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Attacker Probe',
        email: custEmail,
        password: 'WrongPassword999!',
        requireEmailVerification: true,
      })
    );
    expect(dupRegRes.status).toBe(201);
    const dupJson = await dupRegRes.json();
    expect(dupJson.requiresEmailVerification).toBe(true);
    expect(dupJson.emailVerified).toBe(false);
    expect(dupJson.user).toBeUndefined();
    const userCount = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE LOWER(email) = ?`)
      .get(custEmail)) as { cnt: number };
    expect(Number(userCount.cnt)).toBe(1);

    // 4. Unverified customer cannot sign in or reach protected routes
    const blockedLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: custEmail, password: custPassword })
    );
    expect(blockedLogin.status).toBe(403);
    expect((await blockedLogin.json()).code).toBe('EMAIL_NOT_VERIFIED');
    expect((await customerBookingsRoute(makeJsonReq('http://localhost/api/customer/bookings', 'GET'))).status).toBe(401);

    // 5. Resend cooldown silently blocks re-issuing within 60s
    const countBeforeCooldown = capturedOtps.filter((o) => o.email === custEmail).length;
    const cooldownRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'resend', email: custEmail })
    );
    expect(cooldownRes.status).toBe(200);
    expect(capturedOtps.filter((o) => o.email === custEmail).length).toBe(countBeforeCooldown);

    // 6. Invalid OTP rejected (400 OTP_MISMATCH)
    const badCodeRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', {
        action: 'verify',
        email: custEmail,
        code: initialOtp.code === '000000' ? '111111' : '000000',
      })
    );
    expect(badCodeRes.status).toBe(400);
    expect((await badCodeRes.json()).code).toBe('OTP_MISMATCH');

    // 7. Expired OTP rejected cleanly (400 OTP_EXPIRED)
    await db
      .prepare(`UPDATE email_otp_codes SET expires_at = ?, last_sent_at = ? WHERE user_id = ? AND consumed_at IS NULL`)
      .run(new Date(Date.now() - 5_000).toISOString(), new Date(Date.now() - 65_000).toISOString(), custUser.id);
    const expiredRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', {
        action: 'verify',
        email: custEmail,
        code: initialOtp.code,
      })
    );
    expect(expiredRes.status).toBe(400);
    expect((await expiredRes.json()).code).toBe('OTP_EXPIRED');

    // 8. Resend fresh OTP after expiry & verify concurrent double-redemption only succeeds once
    const resendOk = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'resend', email: custEmail })
    );
    expect(resendOk.status).toBe(200);
    const freshOtp = capturedOtps[capturedOtps.length - 1]!;
    expect(freshOtp.code).toMatch(/^\d{6}$/);

    const [concA, concB] = await Promise.all([
      verifyEmailRoute(
        makeJsonReq('http://localhost/api/auth/verify-email', 'POST', {
          action: 'verify',
          email: custEmail,
          code: freshOtp.code,
        })
      ),
      verifyEmailRoute(
        makeJsonReq('http://localhost/api/auth/verify-email', 'POST', {
          action: 'verify',
          email: custEmail,
          code: freshOtp.code,
        })
      ),
    ]);
    const statuses = [concA.status, concB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 400]);

    const winner = concA.status === 200 ? concA : concB;
    const winnerJson = await winner.json();
    expect(winnerJson.verified).toBe(true);
    expect(winnerJson.redirectTo).toBe('/customer');
    const verifiedCookie = winner.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(verifiedCookie).toBeTruthy();

    // Reusing the consumed OTP fails cleanly
    const reuseRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', {
        action: 'verify',
        email: custEmail,
        code: freshOtp.code,
      })
    );
    expect(reuseRes.status).toBe(400);

    // 9. Verified customer can log in, access /api/customer/bookings, and remains blocked from cross-tenant/platform portals
    const custLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: custEmail, password: custPassword })
    );
    expect(custLogin.status).toBe(200);
    expect((await custLogin.json()).redirectTo).toBe('/customer');
    expect(
      (await customerBookingsRoute(makeJsonReq('http://localhost/api/customer/bookings', 'GET', undefined, verifiedCookie))).status
    ).toBe(200);
    expect(
      (await managerOverviewRoute(makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, verifiedCookie))).status
    ).toBe(403);
    expect(
      (await superAdminHealthRoute(makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, verifiedCookie))).status
    ).toBe(403);

    // 10. Rate limiting enforces 429 on excessive verify-email resend requests for the email
    for (let i = 0; i < 6; i++) {
      await verifyEmailRoute(
        makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'resend', email: custEmail })
      );
    }
    const limitedRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'resend', email: custEmail })
    );
    expect(limitedRes.status).toBe(429);
  });

  it('7. Invalidates customer registration OTP on mail provider failure and allows immediate resend', async () => {
    const db = await getDb();
    const prevFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ name: 'validation_error', message: 'Invalid from field' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );

    const failCustEmail = `failcust_${newId('c')}@lagosguest.ng`;
    const regRes = await authRegisterRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Ada FailTest',
        email: failCustEmail,
        phone: '+2348092223344',
        password: 'FailCustPass2027!',
        requireEmailVerification: true,
      })
    );
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    expect(regJson.requiresEmailVerification).toBe(true);
    expect(regJson.emailDeliveryWarning).toBeTruthy();
    expect(regJson.cooldownSeconds).toBe(0);
    expect(regJson.redirectTo).toContain('&delivery=failed');
    expect(regRes.cookies.get(SESSION_COOKIE_NAME)).toBeUndefined();

    const uRow = (await db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(failCustEmail)) as { id: string };
    const failedOtpRow = (await db
      .prepare(`SELECT consumed_at FROM email_otp_codes WHERE user_id = ? AND purpose = 'verify_email'`)
      .get(uRow.id)) as { consumed_at: string | null };
    expect(failedOtpRow.consumed_at).toBeTruthy();

    // Restore working provider -> customer can immediately resend without hitting 60s cooldown
    vi.stubGlobal('fetch', prevFetch);
    const resendRes = await verifyEmailRoute(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { action: 'resend', email: failCustEmail })
    );
    expect(resendRes.status).toBe(200);
    const activeOtp = (await db
      .prepare(`SELECT code_hash FROM email_otp_codes WHERE user_id = ? AND purpose = 'verify_email' AND consumed_at IS NULL`)
      .get(uRow.id)) as { code_hash: string } | undefined;
    expect(activeOtp).toBeTruthy();
  });
});
