import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-session-inactivity-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'session-inactivity-test-secret-32chars';

import { getDb, newId } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { checkClientAuthMe, confirmSessionStillAuthenticated } from '@/lib/auth/client-session';
import {
  clearStoredSessionActivity,
  SessionInactivityController,
  type SessionStorageLike,
} from '@/lib/auth/inactivity-session';
import {
  createUserSession,
  getCurrentSession,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from '@/lib/auth/session';
import {
  DEFAULT_SESSION_INACTIVITY_TIMEOUT_MS,
  DEFAULT_SESSION_WARNING_BEFORE_LOGOUT_MS,
  getSessionInactivityTimeoutMs,
  getSessionWarningBeforeLogoutMs,
} from '@/lib/auth/session-config';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { GET as authMeGet } from '@/app/api/auth/me/route';
import { POST as authLoginPost } from '@/app/api/auth/login/route';
import { POST as authLogoutPost } from '@/app/api/auth/logout/route';
import { POST as authRefreshPost } from '@/app/api/auth/refresh/route';
import { POST as businessesRegisterPost } from '@/app/api/businesses/register/route';
import { GET as managerOverviewGet } from '@/app/api/manager/overview/route';
import { GET as staffWorkspaceGet } from '@/app/api/staff/workspace/route';
import { GET as accountantDashboardGet } from '@/app/api/accountant/dashboard/route';

function makeReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function createMemoryStorage(): SessionStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe('Business User Session Management & 5-Minute Inactivity Policy', () => {
  let bizId = '';
  let branchId = '';
  let deptId = '';

  let ceoUserId = '';
  let ceoEmail = 'ceo-session@zumahotel.test';
  let ceoCookie = '';

  let managerUserId = '';
  let managerCookie = '';

  let accountantUserId = '';
  let accountantCookie = '';

  let receptionistUserId = '';
  let receptionistCookie = '';

  let kitchenUserId = '';
  let kitchenCookie = '';

  const staffPassword = 'ValidStaffPass!2027';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const regRes = await businessesRegisterPost(
      makeReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Zuma Session Test Hotel',
        category: 'Hotels',
        address: '14 Ahmadu Bello Way',
        ownerName: 'Chief Session Owner',
        ownerEmail: ceoEmail,
        ownerPhone: '+2348099988801',
        ownerPassword: staffPassword,
        ownerDateOfBirth: '1988-05-14',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        startMode: 'trial',
        requireEmailVerification: false,
      })
    );
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    bizId = regJson.business.id;
    branchId = regJson.business.primaryBranchId;

    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = ?`).run(ceoEmail);
    const ceoRow = (await db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(ceoEmail)) as {
      id: string;
    };
    ceoUserId = ceoRow.id;

    const deptRow = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`)
      .get(bizId)) as { id: string };
    deptId = deptRow.id;

    // Activate trial subscription for operational endpoint access
    const futureIso = new Date(Date.now() + 7 * 86400_000).toISOString();
    await db
      .prepare(`UPDATE subscriptions SET status = 'active', starts_at = datetime('now'), expires_at = ? WHERE business_id = ?`)
      .run(futureIso, bizId);

    const createBusinessStaff = async (role: keyof typeof ROLE_DEFAULT_PERMISSIONS, email: string) => {
      const uid = newId('usr');
      const eid = newId('emp');
      await db
        .prepare(
          `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, is_active)
           VALUES (?, ?, ?, ?, ?, 'staff', 1, 1)`
        )
        .run(uid, email, `+23480${Math.floor(10000000 + Math.random() * 89999999)}`, hashPassword(staffPassword), `Test ${role}`);
      await db
        .prepare(
          `INSERT INTO employees (id, business_id, branch_id, department_id, user_id, employee_code, role, permissions_json, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        )
        .run(
          eid,
          bizId,
          branchId,
          deptId,
          uid,
          `EMP-${role.toUpperCase().slice(0, 4)}-${Math.floor(100 + Math.random() * 899)}`,
          role,
          JSON.stringify(ROLE_DEFAULT_PERMISSIONS[role])
        );
      const sess = await createUserSession({ userId: uid, businessId: bizId, branchId, deviceInfo: 'vitest' });
      return { uid, cookie: `${SESSION_COOKIE_NAME}=${sess.signedCookie}` };
    };

    const ceoLoginRes = await authLoginPost(
      makeReq('http://localhost/api/auth/login', 'POST', { email: ceoEmail, password: staffPassword })
    );
    expect(ceoLoginRes.status).toBe(200);
    const setCookieHeader = ceoLoginRes.headers.get('set-cookie') || '';
    const match = setCookieHeader.match(/hos_session=([^;]+)/);
    expect(match?.[1]).toBeTruthy();
    ceoCookie = `${SESSION_COOKIE_NAME}=${match![1]}`;

    const mgr = await createBusinessStaff('manager', 'mgr-session@zumahotel.test');
    managerUserId = mgr.uid;
    managerCookie = mgr.cookie;

    const acc = await createBusinessStaff('accountant', 'acc-session@zumahotel.test');
    accountantUserId = acc.uid;
    accountantCookie = acc.cookie;

    const rec = await createBusinessStaff('receptionist', 'rec-session@zumahotel.test');
    receptionistUserId = rec.uid;
    receptionistCookie = rec.cookie;

    const kit = await createBusinessStaff('kitchen', 'kit-session@zumahotel.test');
    kitchenUserId = kit.uid;
    kitchenCookie = kit.cookie;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    for (const ext of ['', '-wal', '-shm']) {
      if (fs.existsSync(`${TEST_DB_PATH}${ext}`)) {
        try {
          fs.unlinkSync(`${TEST_DB_PATH}${ext}`);
        } catch {
          // ignore locked cleanup
        }
      }
    }
  });

  it('1 & 4. Active user remains authenticated past 5 minutes and genuine interaction resets timer + refreshes server session', async () => {
    vi.useFakeTimers();
    const baseTime = Date.now();
    vi.setSystemTime(baseTime);

    const sess = await createUserSession({
      userId: managerUserId,
      businessId: bizId,
      branchId,
      deviceInfo: 'active-test',
    });
    let activeCookie = `${SESSION_COOKIE_NAME}=${sess.signedCookie}`;

    let refreshCount = 0;
    let timeoutFired = false;
    const storage = createMemoryStorage();
    const ctrl = new SessionInactivityController({
      userId: managerUserId,
      storage,
      onRefreshSession: async () => {
        refreshCount += 1;
        const r = await authRefreshPost(makeReq('http://localhost/api/auth/refresh', 'POST', {}, activeCookie));
        expect(r.status).toBe(200);
        const sc = r.headers.get('set-cookie') || '';
        const m = sc.match(/hos_session=([^;]+)/);
        if (m?.[1]) {
          activeCookie = `${SESSION_COOKIE_NAME}=${m[1]}`;
        }
      },
      onTimeout: () => {
        timeoutFired = true;
      },
    });
    ctrl.start();

    // User interacts every 2 minutes up to 8 minutes total -> stays logged in both client & server!
    for (let step = 0; step < 4; step++) {
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
      ctrl.recordUserActivity();
    }

    expect(timeoutFired).toBe(false);
    expect(refreshCount).toBeGreaterThanOrEqual(4);
    expect(ctrl.getSnapshot().warningVisible).toBe(false);

    // Server session remains valid at t = 8m (beyond original 5m creation time!)
    const meAt8m = await authMeGet(makeReq('http://localhost/api/auth/me', 'GET', undefined, activeCookie));
    const meJson = await meAt8m.json();
    expect(meJson.user?.userId).toBe(managerUserId);
    ctrl.stop();
  });

  it('2, 3, 5 & 6. Idle triggers warning 60s before logout (4m), does not log out before 5m, Remain Logged In resets timer, and 5m idle logs out', async () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    vi.setSystemTime(t0);

    const states: Array<{ warningVisible: boolean; secondsRemaining: number; timedOut: boolean }> = [];
    let refreshed = 0;
    let timedOutCount = 0;
    const storage = createMemoryStorage();

    const ctrl = new SessionInactivityController({
      userId: receptionistUserId,
      storage,
      onStateChange: (s) => states.push({ warningVisible: s.warningVisible, secondsRemaining: s.secondsRemaining, timedOut: s.timedOut }),
      onRefreshSession: () => {
        refreshed += 1;
      },
      onTimeout: () => {
        timedOutCount += 1;
      },
    });
    ctrl.start();

    // Advance 3m 59s -> no warning, no logout
    await vi.advanceTimersByTimeAsync(239_000);
    expect(ctrl.getSnapshot().warningVisible).toBe(false);
    expect(ctrl.getSnapshot().timedOut).toBe(false);
    expect(timedOutCount).toBe(0);

    // Advance +1s (exact 4m00s idle -> 60s remaining) -> warning appears!
    await vi.advanceTimersByTimeAsync(1_000);
    const snapAt4m = ctrl.getSnapshot();
    expect(snapAt4m.warningVisible).toBe(true);
    expect(snapAt4m.secondsRemaining).toBe(60);
    expect(timedOutCount).toBe(0);

    // Passive mouse/activity while warning is visible does NOT silently hide warning
    ctrl.recordUserActivity();
    expect(ctrl.getSnapshot().warningVisible).toBe(true);

    // Clicking "Remain Logged In" resets timer & extends server refresh cleanly
    await ctrl.stayLoggedIn();
    expect(refreshed).toBe(1);
    expect(ctrl.getSnapshot().warningVisible).toBe(false);
    expect(ctrl.getSnapshot().secondsRemaining).toBe(300);

    // Now remain genuinely inactive for 4 minutes -> no logout yet
    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    expect(ctrl.getSnapshot().warningVisible).toBe(true);
    expect(timedOutCount).toBe(0);

    // Advance final 60 seconds -> reaches 5 continuous minutes idle -> triggers logout
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(ctrl.getSnapshot().timedOut).toBe(true);
    expect(timedOutCount).toBe(1);
    ctrl.stop();
  });

  it('7 & 8. Browser refresh, route/section navigation, duplicate cookies & transient network errors preserve valid sessions', async () => {
    vi.useFakeTimers();
    const startMs = Date.now();
    vi.setSystemTime(startMs);
    const storage = createMemoryStorage();

    // Simulate user activity at t = 1m, then browser refresh at t = 2m
    const beforeRefresh = new SessionInactivityController({ userId: ceoUserId, storage });
    beforeRefresh.start();
    await vi.advanceTimersByTimeAsync(60_000);
    beforeRefresh.recordUserActivity();
    beforeRefresh.stop();

    await vi.advanceTimersByTimeAsync(60_000); // t = 2m (only 1m since last interaction)
    const afterRefresh = new SessionInactivityController({ userId: ceoUserId, storage });
    afterRefresh.start();
    expect(afterRefresh.getSnapshot().timedOut).toBe(false);
    expect(afterRefresh.getSnapshot().warningVisible).toBe(false);
    expect(afterRefresh.getSnapshot().secondsRemaining).toBe(240);
    afterRefresh.stop();

    // Simulate fresh login AFTER an old stale expired localStorage timestamp -> serverExpiresAtMs wins
    clearStoredSessionActivity(ceoUserId, storage);
    storage.setItem(`hos_last_activity_v1:${ceoUserId}`, String(startMs - 10 * 60_000));
    const freshAfterReLogin = new SessionInactivityController({
      userId: ceoUserId,
      storage,
      serverExpiresAtMs: Date.now() + DEFAULT_SESSION_INACTIVITY_TIMEOUT_MS,
    });
    expect(freshAfterReLogin.getSnapshot().timedOut).toBe(false);
    expect(freshAfterReLogin.getSnapshot().secondsRemaining).toBe(300);

    // Navigating across executive, staff, and accountant APIs keeps authentication intact
    const [ov, ws, acc] = await Promise.all([
      managerOverviewGet(makeReq('http://localhost/api/manager/overview', 'GET', undefined, ceoCookie)),
      staffWorkspaceGet(makeReq('http://localhost/api/staff/workspace', 'GET', undefined, kitchenCookie)),
      accountantDashboardGet(makeReq('http://localhost/api/accountant/dashboard', 'GET', undefined, accountantCookie)),
    ]);
    expect(ov.status).toBe(200);
    expect(ws.status).toBe(200);
    expect(acc.status).toBe(200);

    // Stale/invalid duplicate hos_session cookie ahead of valid cookie does not lock out active user
    const duplicateHeaderCookie = `${SESSION_COOKIE_NAME}=invalid.stale.cookie; ${ceoCookie}`;
    const resolvedDup = await getCurrentSession(makeReq('http://localhost/api/auth/me', 'GET', undefined, duplicateHeaderCookie));
    expect(resolvedDup?.userId).toBe(ceoUserId);

    // Cookie transport maxAge remains 72h while idle timeout is managed without short-cookie loss
    vi.stubEnv('NODE_ENV', 'production');
    const cookieOpts = sessionCookieOptions(new NextRequest('https://www.hospitalityos.ng/api/auth/refresh'));
    expect(cookieOpts.httpOnly).toBe(true);
    expect(cookieOpts.secure).toBe(true);
    expect(cookieOpts.sameSite).toBe('lax');
    expect(cookieOpts.domain).toBe('.hospitalityos.ng');
    expect(cookieOpts.maxAge).toBe(72 * 3600);

    // Transient HTTP 500 or network error on /api/auth/me NEVER falsely marks user unauthenticated!
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Database pool busy' }), { status: 500 })
    );
    expect((await checkClientAuthMe()).status).toBe('transient_error');
    fetchSpy.mockRejectedValueOnce(new TypeError('Network interrupted'));
    expect(await confirmSessionStillAuthenticated()).toBe('unknown');
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ user: null }), { status: 200 }));
    expect(await confirmSessionStillAuthenticated()).toBe('invalid');
  });

  it('9. Expired (>5m idle) and explicitly revoked sessions remain strictly blocked and cannot be refreshed', async () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    vi.setSystemTime(t0);

    // A) Expired after 5 minutes of inactivity (background GET /api/auth/me polling MUST NOT extend expiry!)
    const idleSess = await createUserSession({ userId: kitchenUserId, businessId: bizId, branchId, deviceInfo: 'idle-expire' });
    const idleCookie = `${SESSION_COOKIE_NAME}=${idleSess.signedCookie}`;

    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    const pollAt4m = await authMeGet(makeReq('http://localhost/api/auth/me', 'GET', undefined, idleCookie));
    expect((await pollAt4m.json()).user?.userId).toBe(kitchenUserId);

    // Advance past 5m despite polling at 4m -> server expires session at exact 5m boundary
    await vi.advanceTimersByTimeAsync(61 * 1000);
    const after5mMe = await authMeGet(makeReq('http://localhost/api/auth/me', 'GET', undefined, idleCookie));
    expect((await after5mMe.json()).user).toBeNull();

    const refreshExpired = await authRefreshPost(makeReq('http://localhost/api/auth/refresh', 'POST', {}, idleCookie));
    expect(refreshExpired.status).toBe(401);

    const apiExpired = await staffWorkspaceGet(makeReq('http://localhost/api/staff/workspace', 'GET', undefined, idleCookie));
    expect(apiExpired.status).toBe(401);

    // B) Explicitly revoked / logged-out session cannot be reused or extended
    const revSess = await createUserSession({ userId: accountantUserId, businessId: bizId, branchId, deviceInfo: 'logout-test' });
    const revCookie = `${SESSION_COOKIE_NAME}=${revSess.signedCookie}`;

    const outRes = await authLogoutPost(makeReq('http://localhost/api/auth/logout', 'POST', {}, revCookie));
    expect(outRes.status).toBe(200);
    expect(outRes.headers.get('set-cookie')).toContain('Max-Age=0');

    const postLogoutRefresh = await authRefreshPost(makeReq('http://localhost/api/auth/refresh', 'POST', {}, revCookie));
    expect(postLogoutRefresh.status).toBe(401);

    const postLogoutDash = await accountantDashboardGet(makeReq('http://localhost/api/accountant/dashboard', 'GET', undefined, revCookie));
    expect(postLogoutDash.status).toBe(401);
  });

  it('10. Business owner, manager, accountant, receptionist, and staff follow one uniform centrally configurable inactivity policy', async () => {
    expect(getSessionInactivityTimeoutMs()).toBe(DEFAULT_SESSION_INACTIVITY_TIMEOUT_MS);
    expect(getSessionWarningBeforeLogoutMs()).toBe(DEFAULT_SESSION_WARNING_BEFORE_LOGOUT_MS);

    // Refresh cookies first so all test users are fresh under current clock
    const cookiesByRole = [ceoCookie, managerCookie, accountantCookie, receptionistCookie, kitchenCookie];
    const policies: Array<{ enforceInactivity: boolean; inactivityTimeoutMs: number; warningBeforeLogoutMs: number }> = [];

    for (const ck of cookiesByRole) {
      const refRes = await authRefreshPost(makeReq('http://localhost/api/auth/refresh', 'POST', {}, ck));
      expect(refRes.status).toBe(200);
      const refJson = await refRes.json();
      policies.push(refJson.sessionPolicy);
    }

    for (const p of policies) {
      expect(p.enforceInactivity).toBe(true);
      expect(p.inactivityTimeoutMs).toBe(300_000);
      expect(p.warningBeforeLogoutMs).toBe(60_000);
    }

    // Central env configuration applies uniformly across all business roles
    vi.stubEnv('NEXT_PUBLIC_SESSION_INACTIVITY_TIMEOUT_SECONDS', '420');
    expect(getSessionInactivityTimeoutMs()).toBe(420_000);
    expect(getSessionWarningBeforeLogoutMs()).toBe(60_000);

    for (const ck of cookiesByRole) {
      const meRes = await authMeGet(makeReq('http://localhost/api/auth/me', 'GET', undefined, ck));
      const meJson = await meRes.json();
      expect(meJson.sessionPolicy.inactivityTimeoutMs).toBe(420_000);
    }
  });
});
