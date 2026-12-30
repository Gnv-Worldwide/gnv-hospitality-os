import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase2-auth-sec-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.CRON_SECRET = 'test_cron_secret_9876543210_abcdef_strong';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import {
  hashPassword,
  hashPasswordAsync,
  MAX_NEW_PASSWORD_LENGTH,
  verifyPassword,
  verifyPasswordAsync,
} from '@/lib/auth/crypto';
import { setOtpTestObserver } from '@/lib/auth/otp';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import {
  getTrustedClientIp,
  pruneExpiredRateLimitBuckets,
} from '@/lib/utils/rate-limit';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as registerCustomerRoute } from '@/app/api/auth/register/route';
import { POST as resetPasswordRoute } from '@/app/api/auth/reset-password/route';
import { POST as verifyEmailRoute } from '@/app/api/auth/verify-email/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as managerEmpPost } from '@/app/api/manager/employees/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';

function makeReq(
  url: string,
  method: string,
  body?: unknown,
  options?: {
    cookie?: string;
    headers?: Record<string, string>;
    rawBody?: string;
  }
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...options?.headers,
  };
  if (options?.cookie) {
    headers.cookie = `${SESSION_COOKIE_NAME}=${options.cookie}`;
  }
  const serialized = options?.rawBody !== undefined ? options.rawBody : body !== undefined ? JSON.stringify(body) : undefined;
  return new NextRequest(url, {
    method,
    headers,
    body: serialized,
  });
}

describe('Phase 2 Security Remediation: Authentication, Rate Limiting & Password Verification', () => {
  let superAdminCookie = '';
  let bizId = '';
  let branchId = '';
  let ceoCookie = '';
  const capturedOtps: Array<{ email: string; purpose: string; code: string }> = [];

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);
    setOtpTestObserver((ev) => capturedOtps.push(ev));

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    const regRes = await registerBusinessRoute(
      makeReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Zuma Crest Hotel',
        category: 'Hotels',
        address: '8 Aminu Kano Crescent',
        city: 'Abuja',
        ownerName: 'Ibrahim Musa',
        ownerEmail: 'ceo@zumacrest.test',
        ownerPassword: 'CeoPassword123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    bizId = regJson.business.id;
    branchId = regJson.business.primaryBranchId;

    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@zumacrest.test'`).run();
    await superAdminBizPatch(
      makeReq(
        `http://localhost/api/super-admin/businesses/${bizId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Phase 2 test' },
        { cookie: superAdminCookie }
      ),
      { params: Promise.resolve({ id: bizId }) }
    );

    const ceoLogin = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@zumacrest.test',
        password: 'CeoPassword123!',
      })
    );
    expect(ceoLogin.status).toBe(200);
    ceoCookie = ceoLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create staff and customer test accounts
    const staffRes = await managerEmpPost(
      makeReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ngozi Reception',
          email: 'staff@zumacrest.test',
          password: 'StaffPassword123!',
          role: 'receptionist',
          branchId,
        },
        { cookie: ceoCookie }
      )
    );
    expect(staffRes.status).toBe(201);

    const custRes = await registerCustomerRoute(
      makeReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Chidi Guest',
        email: 'guest@zumacrest.test',
        phone: '+2348011112233',
        password: 'GuestPassword123!',
      })
    );
    expect(custRes.status).toBe(201);

    // Clear buckets after setup
    await db.prepare(`DELETE FROM auth_rate_limit_buckets`).run();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.TRUST_PROXY_HEADERS;
  });

  afterAll(async () => {
    setOtpTestObserver(null);
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
  });

  it('1. Pre-check rejects locked accounts BEFORE password verification (0 scrypt calls after lockout)', async () => {
    process.env.VERCEL = '1';
    const ip = '198.51.100.10';
    const targetEmail = 'staff@zumacrest.test';

    // 4 wrong attempts -> 401; 5th wrong attempt -> 429 & sets IP+account lock
    for (let i = 1; i <= 4; i++) {
      const res = await loginRoute(
        makeReq(
          'http://localhost/api/auth/login',
          'POST',
          { email: targetEmail, password: `WrongPass${i}!` },
          { headers: { 'x-vercel-forwarded-for': ip } }
        )
      );
      expect(res.status).toBe(401);
    }

    const fifthRes = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'WrongPass5!' },
        { headers: { 'x-vercel-forwarded-for': ip } }
      )
    );
    expect(fifthRes.status).toBe(429);
    expect(Number(fifthRes.headers.get('retry-after'))).toBeGreaterThan(0);

    // Spy on node:crypto.scrypt for subsequent post-lockout requests
    const scryptSpy = vi.spyOn(nodeCrypto, 'scrypt');
    const scryptSyncSpy = vi.spyOn(nodeCrypto, 'scryptSync');

    const postLockWrong = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'AnotherWrongPassword!' },
        { headers: { 'x-vercel-forwarded-for': ip } }
      )
    );
    expect(postLockWrong.status).toBe(429);

    const postLockCorrectFromLockedIp = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'StaffPassword123!' },
        { headers: { 'x-vercel-forwarded-for': ip } }
      )
    );
    expect(postLockCorrectFromLockedIp.status).toBe(429);

    expect(scryptSpy).not.toHaveBeenCalled();
    expect(scryptSyncSpy).not.toHaveBeenCalled();

    // Legitimate user on a DIFFERENT IP is NOT locked out by the single attacking IP (anti-DoS)!
    const legitOtherIp = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'StaffPassword123!' },
        { headers: { 'x-vercel-forwarded-for': '203.0.113.77' } }
      )
    );
    expect(legitOtherIp.status).toBe(200);
  });

  it('2. Global account protection enforces progressive cooldown escalation (5m -> 15m) across rotating IPs without burning scrypt', async () => {
    process.env.VERCEL = '1';
    const targetEmail = 'guest@zumacrest.test';

    for (let i = 1; i <= 9; i++) {
      const res = await loginRoute(
        makeReq(
          'http://localhost/api/auth/login',
          'POST',
          { email: targetEmail, password: `RotatingWrong${i}!` },
          { headers: { 'x-vercel-forwarded-for': `198.51.101.${i}` } }
        )
      );
      expect(res.status).toBe(401);
    }

    // 10th distributed failure triggers Stage 1 global progressive lockout (5 minutes)
    const tenth = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'RotatingWrong10!' },
        { headers: { 'x-vercel-forwarded-for': '198.51.101.10' } }
      )
    );
    expect(tenth.status).toBe(429);
    const retryAfter = Number(tenth.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(200);
    expect(retryAfter).toBeLessThanOrEqual(300);

    // 11th request from a brand-new IP is blocked pre-verification with 0 scrypt calls
    const scryptSpy = vi.spyOn(nodeCrypto, 'scrypt');
    const eleventh = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'GuestPassword123!' },
        { headers: { 'x-vercel-forwarded-for': '198.51.101.99' } }
      )
    );
    expect(eleventh.status).toBe(429);
    expect(scryptSpy).not.toHaveBeenCalled();

    // Advance Stage 1 lock expiration -> another failed attempt triggers Stage 2 (15 minutes)
    vi.restoreAllMocks();
    const db = await getDb();
    await db.prepare(`UPDATE auth_rate_limit_buckets SET locked_until_ms = ?`).run(Date.now() - 1000);

    const postCooldownFail = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'Stage2TriggerWrong!' },
        { headers: { 'x-vercel-forwarded-for': '198.51.101.150' } }
      )
    );
    expect(postCooldownFail.status).toBe(429);
    const stage2RetryAfter = Number(postCooldownFail.headers.get('retry-after'));
    expect(stage2RetryAfter).toBeGreaterThan(600);
    expect(stage2RetryAfter).toBeLessThanOrEqual(900);
  });

  it('3. Trusted IP resolution rejects spoofed X-Forwarded-For, tests header precedence, and avoids shared null-IP lockouts', async () => {
    // Untrusted direct Node environment ignores arbitrary client X-Forwarded-For and returns null
    const directReq = makeReq('http://localhost/api/auth/login', 'POST', {}, {
      headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' },
    });
    expect(getTrustedClientIp(directReq)).toBeNull();

    // Without a trusted IP, 35 failed logins for unrelated accounts do NOT trigger a shared IP burst 429
    for (let i = 1; i <= 35; i++) {
      const noIpRes = await loginRoute(
        makeReq('http://localhost/api/auth/login', 'POST', {
          email: `no-ip-user-${i}@zumacrest.test`,
          password: 'WrongPassword!',
        })
      );
      expect(noIpRes.status).toBe(401);
    }

    // Self-hosted mode (TRUST_PROXY_HEADERS=true): prefers x-real-ip, falls back to rightmost x-forwarded-for
    process.env.TRUST_PROXY_HEADERS = 'true';
    expect(
      getTrustedClientIp(
        makeReq('http://localhost/api/auth/login', 'POST', {}, {
          headers: { 'x-real-ip': '203.0.113.11', 'x-forwarded-for': '1.2.3.4, 203.0.113.22' },
        })
      )
    ).toBe('203.0.113.11');
    expect(
      getTrustedClientIp(
        makeReq('http://localhost/api/auth/login', 'POST', {}, {
          headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.22' },
        })
      )
    ).toBe('203.0.113.22');
    delete process.env.TRUST_PROXY_HEADERS;

    // Vercel edge: strictly prefers x-vercel-forwarded-for -> x-real-ip, and NEVER falls back to arbitrary x-forwarded-for
    process.env.VERCEL = '1';
    expect(
      getTrustedClientIp(
        makeReq('http://localhost/api/auth/login', 'POST', {}, {
          headers: {
            'x-forwarded-for': '1.2.3.4, 9.9.9.9',
            'x-real-ip': '203.0.113.77',
            'x-vercel-forwarded-for': '203.0.113.88',
          },
        })
      )
    ).toBe('203.0.113.88');
    expect(
      getTrustedClientIp(
        makeReq('http://localhost/api/auth/login', 'POST', {}, {
          headers: {
            'x-forwarded-for': '1.2.3.4, 9.9.9.9',
            'x-real-ip': '203.0.113.77',
          },
        })
      )
    ).toBe('203.0.113.77');
    expect(
      getTrustedClientIp(
        makeReq('http://localhost/api/auth/login', 'POST', {}, {
          headers: { 'x-forwarded-for': '1.2.3.4, 9.9.9.9' },
        })
      )
    ).toBeNull();

    // Rotating attacker-supplied X-Forwarded-For with fixed Vercel edge IP still hits same IP bucket
    for (let i = 1; i <= 4; i++) {
      const res = await loginRoute(
        makeReq(
          'http://localhost/api/auth/login',
          'POST',
          { email: 'ceo@zumacrest.test', password: `SpoofBad${i}!` },
          {
            headers: {
              'x-forwarded-for': `10.0.${i}.1`,
              'x-vercel-forwarded-for': '192.0.2.44',
            },
          }
        )
      );
      expect(res.status).toBe(401);
    }
    const fifthSpoofed = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: 'ceo@zumacrest.test', password: 'SpoofBad5!' },
        {
          headers: {
            'x-forwarded-for': '10.99.99.99',
            'x-vercel-forwarded-for': '192.0.2.44',
          },
        }
      )
    );
    expect(fifthSpoofed.status).toBe(429);
  });

  it('4. Active 15-minute lockout buckets survive 60s cleanup and recover cleanly upon expiration', async () => {
    const db = await getDb();
    process.env.VERCEL = '1';
    const edgeIp = '192.0.2.55';
    const targetEmail = 'staff@zumacrest.test';

    for (let i = 1; i <= 5; i++) {
      await loginRoute(
        makeReq(
          'http://localhost/api/auth/login',
          'POST',
          { email: targetEmail, password: `ExpireBad${i}!` },
          { headers: { 'x-vercel-forwarded-for': edgeIp } }
        )
      );
    }

    // Also add an already-expired 60s burst row
    const elevenMinutesAgo = Date.now() - 11 * 60_000;
    await db
      .prepare(
        `INSERT INTO auth_rate_limit_buckets (key_hash, window_start_ms, request_count, expires_at_ms, locked_until_ms)
         VALUES ('expired_60s_bucket_test', ?, 5, ?, 0)`
      )
      .run(elevenMinutesAgo, elevenMinutesAgo + 60_000);

    // Run cleanup at current time -> expired 60s row is pruned, active 15m lock survives!
    await pruneExpiredRateLimitBuckets(Date.now());

    const expiredLeft = await db
      .prepare(`SELECT key_hash FROM auth_rate_limit_buckets WHERE key_hash = 'expired_60s_bucket_test'`)
      .get();
    expect(expiredLeft).toBeUndefined();

    const stillLocked = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'StaffPassword123!' },
        { headers: { 'x-vercel-forwarded-for': edgeIp } }
      )
    );
    expect(stillLocked.status).toBe(429);

    // Simulate natural lock + window expiration (20 minutes later) -> cleanup removes & user can sign in cleanly
    const futureMs = Date.now() + 20 * 60_000;
    const pruned = await pruneExpiredRateLimitBuckets(futureMs);
    expect(pruned).toBeGreaterThanOrEqual(1);

    // Also clear any global bucket from earlier test if present, and simulate DB expiry for targeted edgeIp lock
    await db
      .prepare(`UPDATE auth_rate_limit_buckets SET expires_at_ms = ?, locked_until_ms = ?`)
      .run(Date.now() - 1000, Date.now() - 1000);

    const recovered = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'StaffPassword123!' },
        { headers: { 'x-vercel-forwarded-for': edgeIp } }
      )
    );
    expect(recovered.status).toBe(200);
  });

  it('5. Successful login and OTP password reset clear stale failed-attempt counters immediately', async () => {
    process.env.VERCEL = '1';
    const edgeIp = '192.0.2.80';
    const targetEmail = 'staff@zumacrest.test';
    const db = await getDb();
    await db.prepare(`DELETE FROM auth_rate_limit_buckets`).run();

    // 4 wrong failures (under 5-fail threshold)
    for (let i = 1; i <= 4; i++) {
      const r = await loginRoute(
        makeReq(
          'http://localhost/api/auth/login',
          'POST',
          { email: targetEmail, password: `NearLimit${i}!` },
          { headers: { 'x-vercel-forwarded-for': edgeIp } }
        )
      );
      expect(r.status).toBe(401);
    }

    // Valid login succeeds AND clears stale failure counters
    const okLogin = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'StaffPassword123!' },
        { headers: { 'x-vercel-forwarded-for': edgeIp } }
      )
    );
    expect(okLogin.status).toBe(200);

    // Another single typo right after MUST return 401 (NOT 429 from stale counter!)
    const freshTypo = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'SingleTypo!' },
        { headers: { 'x-vercel-forwarded-for': edgeIp } }
      )
    );
    expect(freshTypo.status).toBe(401);

    // Lock the account, then recover via password-reset OTP -> clears lockout immediately
    for (let i = 1; i <= 4; i++) {
      await loginRoute(
        makeReq(
          'http://localhost/api/auth/login',
          'POST',
          { email: targetEmail, password: `LockAgain${i}!` },
          { headers: { 'x-vercel-forwarded-for': edgeIp } }
        )
      );
    }
    const lockedRes = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'StaffPassword123!' },
        { headers: { 'x-vercel-forwarded-for': edgeIp } }
      )
    );
    expect(lockedRes.status).toBe(429);

    const otpReq = await resetPasswordRoute(
      makeReq(
        'http://localhost/api/auth/reset-password',
        'POST',
        { action: 'request', email: targetEmail },
        { headers: { 'x-vercel-forwarded-for': edgeIp } }
      )
    );
    expect(otpReq.status).toBe(200);
    const otpRec = [...capturedOtps].reverse().find((o) => o.email === targetEmail && o.purpose === 'reset_password')!;

    const resetDone = await resetPasswordRoute(
      makeReq(
        'http://localhost/api/auth/reset-password',
        'POST',
        {
          action: 'confirm',
          email: targetEmail,
          code: otpRec.code,
          newPassword: 'RecoveredStaffPass99!',
          confirmPassword: 'RecoveredStaffPass99!',
        },
        { headers: { 'x-vercel-forwarded-for': edgeIp } }
      )
    );
    expect(resetDone.status).toBe(200);

    const loginAfterReset = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: targetEmail, password: 'RecoveredStaffPass99!' },
        { headers: { 'x-vercel-forwarded-for': edgeIp } }
      )
    );
    expect(loginAfterReset.status).toBe(200);
  });

  it('6. Rejects oversized/whitespace passwords & malformed hashes without CPU waste, while preserving legacy >128 char logins', async () => {
    const db = await getDb();
    await db.prepare(`DELETE FROM auth_rate_limit_buckets`).run();

    // Preserved hash format check (32 hex salt : 128 hex digest)
    const syncHash = hashPassword('ValidPass123!');
    const asyncHash = await hashPasswordAsync('ValidPass123!');
    expect(syncHash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/i);
    expect(asyncHash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/i);
    expect(verifyPassword('ValidPass123!', asyncHash)).toBe(true);
    expect(await verifyPasswordAsync('ValidPass123!', syncHash)).toBe(true);

    // Malformed hashes fail BEFORE scrypt executes
    const scryptSpy = vi.spyOn(nodeCrypto, 'scrypt');
    const scryptSyncSpy = vi.spyOn(nodeCrypto, 'scryptSync');
    expect(verifyPassword('anything', 'not-even-two-parts')).toBe(false);
    expect(verifyPassword('anything', 'deadbeef:tooshort')).toBe(false);
    expect(await verifyPasswordAsync('anything', `${'a'.repeat(32)}:${'z'.repeat(128)}`)).toBe(false);
    expect(await verifyPasswordAsync('X'.repeat(5000), asyncHash)).toBe(false);
    expect(scryptSpy).not.toHaveBeenCalled();
    expect(scryptSyncSpy).not.toHaveBeenCalled();

    // Oversized / >128 / whitespace-only new passwords rejected across signup, reset & employee creation
    const tooLongNew = 'P'.repeat(MAX_NEW_PASSWORD_LENGTH + 1);
    const hugePassword = 'A'.repeat(10_000);

    const custBlank = await registerCustomerRoute(
      makeReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Space Guest',
        email: 'space-guest@zumacrest.test',
        password: '      ',
      })
    );
    expect(custBlank.status).toBe(400);

    const cust129 = await registerCustomerRoute(
      makeReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Long Guest',
        email: 'long-guest@zumacrest.test',
        password: tooLongNew,
      })
    );
    expect(cust129.status).toBe(400);

    const reset129 = await resetPasswordRoute(
      makeReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'confirm',
        email: 'ceo@zumacrest.test',
        code: '123456',
        newPassword: tooLongNew,
        confirmPassword: tooLongNew,
      })
    );
    expect(reset129.status).toBe(400);

    const bizReg129 = await registerBusinessRoute(
      makeReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Long Password Palace',
        category: 'Hotels',
        address: '10 Marina',
        city: 'Lagos',
        ownerName: 'Adaeze Long',
        ownerEmail: 'long-biz@zumacrest.test',
        ownerPassword: tooLongNew,
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(bizReg129.status).toBe(400);

    const empBlank = await managerEmpPost(
      makeReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Blank Emp',
          email: 'blank-emp@zumacrest.test',
          password: '        ',
          role: 'waiter',
          branchId,
        },
        { cookie: ceoCookie }
      )
    );
    expect(empBlank.status).toBe(400);

    const loginDoS = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@zumacrest.test',
        password: hugePassword,
      })
    );
    expect(loginDoS.status).toBe(401);
    expect(scryptSpy).not.toHaveBeenCalled();

    // Legacy compatibility: existing user with a pre-existing 160-char password still authenticates seamlessly!
    const legacyLongPw = 'LegacyPassphrase_' + 'X'.repeat(143);
    const legacyUserId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, is_active)
         VALUES (?, 'legacy160@zumacrest.test', '+2348099988877', ?, 'Legacy Passphrase User', 'customer', 1, 1)`
      )
      .run(legacyUserId, hashPassword(legacyLongPw));

    const legacyLoginOk = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'legacy160@zumacrest.test',
        password: legacyLongPw,
      })
    );
    expect(legacyLoginOk.status).toBe(200);
  });

  it('7. Enforces bounded JSON request size (413) & rejects malformed/non-object JSON (400)', async () => {
    const db = await getDb();
    await db.prepare(`DELETE FROM auth_rate_limit_buckets`).run();

    const oversizedRaw = JSON.stringify({
      email: 'ceo@zumacrest.test',
      password: 'A'.repeat(20_000),
    });

    const tooBigRes = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', undefined, { rawBody: oversizedRaw })
    );
    expect(tooBigRes.status).toBe(413);

    const badJsonRes = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', undefined, { rawBody: '{"email":"a@b.c",' })
    );
    expect(badJsonRes.status).toBe(400);

    const arrayJsonRes = await registerCustomerRoute(
      makeReq('http://localhost/api/auth/register', 'POST', undefined, { rawBody: '["bad"]' })
    );
    expect(arrayJsonRes.status).toBe(400);
  });

  it('8. Equalizes unknown-account scrypt timing, enforces portal separation, and throttles unverified business recovery', async () => {
    const db = await getDb();
    await db.prepare(`DELETE FROM auth_rate_limit_buckets`).run();

    // Unknown user executes dummy scrypt check instead of fast-path timing leak
    const scryptSpy = vi.spyOn(nodeCrypto, 'scrypt');
    const missingLogin = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'nonexistent-person@zumacrest.test',
        password: 'SomePassword123!',
      })
    );
    expect(missingLogin.status).toBe(401);
    expect(scryptSpy).toHaveBeenCalledTimes(1);

    // Portal enforcement:
    // Customer cannot sign into Staff portal
    const custOnStaff = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'guest@zumacrest.test',
        password: 'GuestPassword123!',
        portal: 'staff',
      })
    );
    expect(custOnStaff.status).toBe(403);

    // Platform Super Admin cannot sign into Staff or Customer-only portals
    const adminOnStaff = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'superadmin@gnvworldwide.com',
        password: 'GnvSuperAdmin2027!',
        portal: 'staff',
      })
    );
    expect(adminOnStaff.status).toBe(403);

    const adminOnCust = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'superadmin@gnvworldwide.com',
        password: 'GnvSuperAdmin2027!',
        portal: 'customer',
      })
    );
    expect(adminOnCust.status).toBe(403);

    // Staff cannot sign into Customer-only flow
    const ceoOnCust = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@zumacrest.test',
        password: 'CeoPassword123!',
        portal: 'customer',
      })
    );
    expect(ceoOnCust.status).toBe(403);

    // Invalid portal value returns 400
    const badPortal = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@zumacrest.test',
        password: 'CeoPassword123!',
        portal: 'super_admin_hack',
      })
    );
    expect(badPortal.status).toBe(400);

    // Shared /login (omitted portal) preserves normal routing across Super Admin, CEO, and Customer
    const sharedSa = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(sharedSa.status).toBe(200);
    expect(sharedSa.body.redirectTo).toBe('/super-admin');

    const sharedCeo = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@zumacrest.test',
        password: 'CeoPassword123!',
      })
    );
    expect(sharedCeo.status).toBe(200);
    expect((await sharedCeo.json()).redirectTo).toBe('/manager');

    // Unverified founder registration retry wrong-password brute force is throttled across rotating IPs
    process.env.VERCEL = '1';
    const unverifiedEmail = 'unverified-founder@zumacrest.test';
    const unverifiedReg = await registerBusinessRoute(
      makeReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Unverified Palace',
        category: 'Hotels',
        address: '99 Marina',
        city: 'Lagos',
        ownerName: 'Adaeze Unverified',
        ownerEmail: unverifiedEmail,
        ownerPassword: 'FounderPassword123!',
        ownerDateOfBirth: '1988-05-14',
        requireEmailVerification: true,
      })
    );
    expect(unverifiedReg.status).toBe(201);

    for (let i = 1; i <= 9; i++) {
      const retryBad = await registerBusinessRoute(
        makeReq(
          'http://localhost/api/businesses/register',
          'POST',
          {
            businessName: 'Unverified Palace',
            category: 'Hotels',
            address: '99 Marina',
            city: 'Lagos',
            ownerName: 'Adaeze Unverified',
            ownerEmail: unverifiedEmail,
            ownerPassword: `WrongFounder${i}!`,
            ownerDateOfBirth: '1988-05-14',
            requireEmailVerification: true,
          },
          { headers: { 'x-vercel-forwarded-for': `203.0.114.${i}` } }
        )
      );
      expect(retryBad.status).toBe(409);
    }

    const tenthBadLocked = await registerBusinessRoute(
      makeReq(
        'http://localhost/api/businesses/register',
        'POST',
        {
          businessName: 'Unverified Palace',
          category: 'Hotels',
          address: '99 Marina',
          city: 'Lagos',
          ownerName: 'Adaeze Unverified',
          ownerEmail: unverifiedEmail,
          ownerPassword: 'WrongFounder10!',
          ownerDateOfBirth: '1988-05-14',
          requireEmailVerification: true,
        },
        { headers: { 'x-vercel-forwarded-for': '203.0.114.10' } }
      )
    );
    expect(tenthBadLocked.status).toBe(429);
    expect(Number(tenthBadLocked.headers.get('retry-after'))).toBeGreaterThan(0);

    const eleventhLocked = await registerBusinessRoute(
      makeReq(
        'http://localhost/api/businesses/register',
        'POST',
        {
          businessName: 'Unverified Palace',
          category: 'Hotels',
          address: '99 Marina',
          city: 'Lagos',
          ownerName: 'Adaeze Unverified',
          ownerEmail: unverifiedEmail,
          ownerPassword: 'FounderPassword123!',
          ownerDateOfBirth: '1988-05-14',
          requireEmailVerification: true,
        },
        { headers: { 'x-vercel-forwarded-for': '203.0.114.99' } }
      )
    );
    expect(eleventhLocked.status).toBe(429);
    expect(Number(eleventhLocked.headers.get('retry-after'))).toBeGreaterThan(0);

    // Burst rate limit on business-register also sets Retry-After
    const burstIp = '203.0.115.20';
    for (let i = 1; i <= 30; i++) {
      await registerBusinessRoute(
        makeReq(
          'http://localhost/api/businesses/register',
          'POST',
          { businessName: '' },
          { headers: { 'x-vercel-forwarded-for': burstIp } }
        )
      );
    }
    const burstLimited = await registerBusinessRoute(
      makeReq(
        'http://localhost/api/businesses/register',
        'POST',
        { businessName: '' },
        { headers: { 'x-vercel-forwarded-for': burstIp } }
      )
    );
    expect(burstLimited.status).toBe(429);
    expect(Number(burstLimited.headers.get('retry-after'))).toBeGreaterThan(0);

    // verify-email resend returns IDENTICAL status & structure for missing, verified, inactive, and cooldown-active accounts
    const inactiveEmail = 'inactive-verify@zumacrest.test';
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, is_active)
         VALUES (?, ?, '+2348012340000', ?, 'Inactive User', 'ceo', 0, 0)`
      )
      .run(newId('usr'), inactiveEmail, hashPassword('InactivePass123!'));

    const resendMissing = await verifyEmailRoute(
      makeReq('http://localhost/api/auth/verify-email', 'POST', {
        action: 'resend',
        email: 'never-registered@zumacrest.test',
      })
    );
    const resendVerified = await verifyEmailRoute(
      makeReq('http://localhost/api/auth/verify-email', 'POST', {
        action: 'resend',
        email: 'ceo@zumacrest.test',
      })
    );
    const resendInactive = await verifyEmailRoute(
      makeReq('http://localhost/api/auth/verify-email', 'POST', {
        action: 'resend',
        email: inactiveEmail,
      })
    );

    // Cooldown-active existing unverified account returns identical 200 and sends NO second OTP
    const otpsBeforeResend = capturedOtps.filter((o) => o.email === unverifiedEmail).length;
    await db.prepare(`UPDATE email_otp_codes SET last_sent_at = ? WHERE LOWER(email) = ?`).run(new Date().toISOString(), unverifiedEmail);
    const resendCooldown = await verifyEmailRoute(
      makeReq('http://localhost/api/auth/verify-email', 'POST', {
        action: 'resend',
        email: unverifiedEmail,
      })
    );
    expect(capturedOtps.filter((o) => o.email === unverifiedEmail).length).toBe(otpsBeforeResend);

    const expectedResendBody = {
      ok: true,
      cooldownSeconds: 60,
      message: 'If this email needs verification, a 6-digit verification code has been sent.',
    };
    for (const r of [resendMissing, resendVerified, resendInactive, resendCooldown]) {
      expect(r.status).toBe(200);
      const json = await r.json();
      expect(json.warning).toBeUndefined();
      expect(json.deliveryChannel).toBeUndefined();
      expect(json).toEqual(expectedResendBody);
    }
  });

  it('9. Concurrent failed login bursts update atomic DB counters safely without race corruption', async () => {
    const db = await getDb();
    await db.prepare(`DELETE FROM auth_rate_limit_buckets`).run();
    process.env.VERCEL = '1';

    const concurrentEmail = 'ceo@zumacrest.test';
    const burst = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        loginRoute(
          makeReq(
            'http://localhost/api/auth/login',
            'POST',
            { email: concurrentEmail, password: `ConcurrentBad${idx}!` },
            { headers: { 'x-vercel-forwarded-for': `198.18.0.${idx + 1}` } }
          )
        )
      )
    );

    const statuses = burst.map((r) => r.status);
    expect(statuses.every((s) => s === 401 || s === 429)).toBe(true);
    expect(statuses.some((s) => s === 429)).toBe(true);

    // Following burst, the account must remain deterministically locked
    const postBurst = await loginRoute(
      makeReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: concurrentEmail, password: 'CeoPassword123!' },
        { headers: { 'x-vercel-forwarded-for': '198.18.0.250' } }
      )
    );
    expect(postBurst.status).toBe(429);
  });
});
