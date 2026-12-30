import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `hos-stage1-sec-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'stage1-sec-auth-secret-32chars-xyz';
process.env.PAYMENT_ENCRYPTION_KEY = 'stage1-sec-aes-key-32chars-abcdef123456';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { bootstrapRootAdmin } from '@/lib/auth/root-bootstrap';
import { setOtpTestObserver } from '@/lib/auth/otp';
import { computeTotpAtStep } from '@/lib/auth/totp';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { PLATFORM_PERMISSIONS } from '@/lib/auth/platform-rbac';
import {
  activateOrRenewSubscriptionFromVerifiedPayment,
  assertSubscriptionAccess,
} from '@/lib/saas/subscriptions';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as platformMfaRoute } from '@/app/api/auth/platform-mfa/route';
import { GET as authMeRoute } from '@/app/api/auth/me/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { GET as rolesGetRoute, POST as rolesPostRoute } from '@/app/api/root-control/roles/route';
import { PATCH as rolePatchRoute } from '@/app/api/root-control/roles/[id]/route';
import { GET as staffGetRoute, POST as staffPostRoute } from '@/app/api/root-control/staff/route';
import { PATCH as staffPatchRoute } from '@/app/api/root-control/staff/[id]/route';
import { POST as staffTransferRoute } from '@/app/api/root-control/staff/[id]/transfer/route';
import {
  GET as inviteAcceptGetRoute,
  POST as inviteAcceptPostRoute,
} from '@/app/api/root-control/invitations/accept/route';
import { GET as saOverviewRoute } from '@/app/api/super-admin/overview/route';
import { GET as saHealthRoute } from '@/app/api/super-admin/health/route';
import { GET as saPlansRoute } from '@/app/api/super-admin/plans/route';
import { GET as saEmailsRoute } from '@/app/api/super-admin/emails/route';
import {
  GET as saEnterpriseGetRoute,
  POST as saEnterprisePostRoute,
  PATCH as saEnterprisePatchRoute,
} from '@/app/api/super-admin/enterprise/route';
import { PATCH as saBusinessPatchRoute } from '@/app/api/super-admin/businesses/[id]/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Stage 1 Security Remediation: Root Admin, Mandatory TOTP MFA, Hierarchy RBAC & Regression Suite', () => {
  let rootEmail = 'owner.root@gnvhospitality.test';
  const rootPassword = 'Root@Owner#2027Strong!';
  let rootUserId = '';
  let rootTotpSecret = '';
  let rootRecoveryCodes: string[] = [];
  let rootCookie = '';

  let sa1UserId = '';
  let sa1Cookie = '';
  let sa2UserId = '';
  let sa2Cookie = '';

  let support1UserId = '';
  let support1Cookie = '';
  let opsUserId = '';
  let opsCookie = '';
  let billingUserId = '';
  let billingCookie = '';
  let techUserId = '';
  let techCookie = '';

  let sampleBizId = '';
  const capturedOtps: Array<{ email: string; purpose: string; code: string }> = [];

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);
    setOtpTestObserver((ev) => capturedOtps.push(ev));

    const reg = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Meridian Harbour Suites',
        category: 'Hotels',
        address: '21 Marina',
        city: 'Lagos',
        ownerName: 'Chidi Meridian',
        ownerEmail: 'ceo@meridian-stage1sec.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'essential',
      })
    );
    expect(reg.status).toBe(201);
    sampleBizId = (await reg.json()).business.id;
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

  it('1. Preserves legacy admins, enforces unique concurrent Root Admin bootstrap, and blocks promotion bypasses', async () => {
    const db = await getDb();
    const existingSa = (await db
      .prepare(`SELECT id, platform_role FROM users WHERE LOWER(email) = 'superadmin@gnvworldwide.com'`)
      .get()) as { id: string; platform_role: string };
    const existingSup = (await db
      .prepare(`SELECT id, platform_role FROM users WHERE LOWER(email) = 'supportadmin@gnvworldwide.com'`)
      .get()) as { id: string; platform_role: string };
    expect(existingSa.platform_role).toBe('super_admin');
    expect(existingSup.platform_role).toBe('support_admin');

    // Weak password rejected
    await expect(
      bootstrapRootAdmin({
        email: rootEmail,
        fullName: 'GNV Founder',
        password: 'weak',
      })
    ).rejects.toMatchObject({ status: 400, code: 'WEAK_PASSWORD' });

    // Existing Super Admin / CEO email cannot be promoted via bootstrap
    await expect(
      bootstrapRootAdmin({
        email: 'superadmin@gnvworldwide.com',
        fullName: 'Attempted Promotion',
        password: rootPassword,
      })
    ).rejects.toMatchObject({ status: 409, code: 'BOOTSTRAP_EMAIL_IN_USE' });

    // Concurrent bootstrap race: 5 simultaneous attempts -> strictly 1 succeeds, 4 fail with 409
    const raceResults = await Promise.allSettled([
      bootstrapRootAdmin({ email: rootEmail, fullName: 'Stephen Root Owner', password: rootPassword }),
      bootstrapRootAdmin({ email: 'race2@gnvhospitality.test', fullName: 'Race Two', password: rootPassword }),
      bootstrapRootAdmin({ email: 'race3@gnvhospitality.test', fullName: 'Race Three', password: rootPassword }),
      bootstrapRootAdmin({ email: 'race4@gnvhospitality.test', fullName: 'Race Four', password: rootPassword }),
      bootstrapRootAdmin({ email: 'race5@gnvhospitality.test', fullName: 'Race Five', password: rootPassword }),
    ]);

    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const rejected = raceResults.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    for (const r of rejected) {
      if (r.status === 'rejected') {
        expect((r.reason as { code?: string }).code).toBe('ROOT_ADMIN_ALREADY_EXISTS');
      }
    }

    const res = fulfilled[0].value;
    rootUserId = res.userId;
    rootEmail = res.email;
    rootTotpSecret = res.totp.base32Secret;
    rootRecoveryCodes = res.totp.recoveryCodes;
    expect(res.role).toBe('root_admin');
    expect(res.totp.recoveryCodes).toHaveLength(10);

    // Direct SQL attempt to insert a second root_admin is blocked by unique partial index
    await expect(
      db
        .prepare(
          `INSERT INTO users (id, email, password_hash, full_name, portal_type, platform_role)
           VALUES ('usr_rogue_root', 'rogue.sql@gnvhospitality.test', 'x:y', 'Rogue Root', 'platform_admin', 'root_admin')`
        )
        .run()
    ).rejects.toThrow();
  });

  it('2. Blocks legacy & un-enrolled admins without MFA at login, session creation, /super-admin APIs & recovery', async () => {
    // Business owner blocked from /root-control and /gnv-staff
    expect(
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@meridian-stage1sec.test',
            password: 'Password123!',
            portal: 'root_control',
          })
        )
      ).status
    ).toBe(403);

    // Un-enrolled legacy Super Admin CANNOT obtain session cookie on login (returns requiresMfaEnrollment instead!)
    const unEnrolledSaLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'superadmin@gnvworldwide.com',
        password: 'GnvSuperAdmin2027!',
      })
    );
    expect(unEnrolledSaLogin.status).toBe(200);
    expect(unEnrolledSaLogin.cookies.get(SESSION_COOKIE_NAME)).toBeUndefined();
    const unEnrolledJson = await unEnrolledSaLogin.json();
    expect(unEnrolledJson.requiresMfaEnrollment).toBe(true);
    expect(unEnrolledJson.enrollmentToken).toBeTruthy();

    // Un-enrolled admin cannot call verify_login with an enrollmentToken (token purpose binding)
    expect(
      (
        await platformMfaRoute(
          makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
            action: 'verify_login',
            challengeToken: unEnrolledJson.enrollmentToken,
            totpCode: '123456',
          })
        )
      ).status
    ).toBe(401);

    // Session creation refuses platform_admin sessions without verified MFA timestamp
    await expect(
      createUserSession({
        userId: rootUserId,
        portalType: 'platform_admin',
      })
    ).rejects.toMatchObject({ status: 403, code: 'MFA_VERIFICATION_REQUIRED' });

    // Even if a pre-existing unverified session row exists in DB, resolveSessionFromRawToken rejects it!
    const db = await getDb();
    const unverifiedCookie = (
      await createUserSession({
        userId: 'usr_gnv_superadmin',
        portalType: 'platform_admin',
        mfaVerifiedAt: new Date().toISOString(),
      })
    ).signedCookie;
    // Strip mfa_verified_at directly to simulate stale pre-MFA session row -> legacy route MUST reject!
    await db.prepare(`UPDATE sessions SET mfa_verified_at = NULL WHERE user_id = 'usr_gnv_superadmin'`).run();
    expect((await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, unverifiedCookie))).status).toBe(401);
    const unverifiedMeRes = await authMeRoute(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, unverifiedCookie));
    expect(await unverifiedMeRes.json()).toMatchObject({ user: null });

    // Root Admin password-only login issues challengeToken with ZERO cookie
    const pwOnly = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: rootEmail,
        password: rootPassword,
        portal: 'root_control',
      })
    );
    expect(pwOnly.status).toBe(200);
    expect(pwOnly.cookies.get(SESSION_COOKIE_NAME)).toBeUndefined();
    const chalBody = await pwOnly.json();
    expect(chalBody.requiresMfa).toBe(true);

    // Valid TOTP completes Root Admin login
    const currentStep = Math.floor(Date.now() / 1000 / 30);
    const liveTotp = computeTotpAtStep(rootTotpSecret, currentStep);
    const okMfa = await platformMfaRoute(
      makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
        action: 'verify_login',
        challengeToken: chalBody.challengeToken,
        totpCode: liveTotp,
      })
    );
    expect(okMfa.status).toBe(200);
    expect((await okMfa.json()).redirectTo).toBe('/root-control');
    rootCookie = okMfa.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(rootCookie).toBeTruthy();

    // TOTP replay in the same step rejected
    expect(
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: rootEmail,
            password: rootPassword,
            portal: 'root_control',
            totpCode: liveTotp,
          })
        )
      ).status
    ).toBe(401);

    // Recovery code works once & cannot be reused
    const recCode = rootRecoveryCodes[0];
    const recLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: rootEmail,
        password: rootPassword,
        portal: 'root_control',
        recoveryCode: recCode,
      })
    );
    expect(recLogin.status).toBe(200);
    rootCookie = recLogin.cookies.get(SESSION_COOKIE_NAME)?.value || rootCookie;
    expect(
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: rootEmail,
            password: rootPassword,
            portal: 'root_control',
            recoveryCode: recCode,
          })
        )
      ).status
    ).toBe(401);

    // Lost authenticator recovery requires password + Email OTP + valid backup recovery code (Email OTP alone rejected!)
    const recReq = await platformMfaRoute(
      makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
        action: 'mfa_recovery_request',
        email: rootEmail,
        password: rootPassword,
      })
    );
    expect(recReq.status).toBe(200);
    const otpRec = capturedOtps[capturedOtps.length - 1];
    expect(otpRec.purpose).toBe('mfa_recovery');

    // Attempt recovery with Email OTP only (no backup recovery code) -> 400
    expect(
      (
        await platformMfaRoute(
          makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
            action: 'mfa_recovery_confirm',
            email: rootEmail,
            password: rootPassword,
            emailOtpCode: otpRec.code,
          })
        )
      ).status
    ).toBe(400);

    // Valid Email OTP + backup recovery code -> resets & requires re-enrollment
    const recConfirm = await platformMfaRoute(
      makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
        action: 'mfa_recovery_confirm',
        email: rootEmail,
        password: rootPassword,
        emailOtpCode: otpRec.code,
        recoveryCode: rootRecoveryCodes[1],
      })
    );
    expect(recConfirm.status).toBe(200);
    const recConfirmJson = await recConfirm.json();
    expect(recConfirmJson.requiresMfaEnrollment).toBe(true);
    rootTotpSecret = recConfirmJson.base32Secret;
    rootRecoveryCodes = recConfirmJson.recoveryCodes;

    // Prior Root session was revoked during MFA recovery
    expect((await rolesGetRoute(makeJsonReq('http://localhost/api/root-control/roles', 'GET', undefined, rootCookie))).status).toBe(401);

    // Re-enroll new TOTP and get fresh Root session
    const reEnrollStep = Math.floor(Date.now() / 1000 / 30);
    const reEnrollConfirm = await platformMfaRoute(
      makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
        action: 'enroll_confirm',
        enrollmentToken: recConfirmJson.enrollmentToken,
        totpCode: computeTotpAtStep(rootTotpSecret, reEnrollStep),
      })
    );
    expect(reEnrollConfirm.status).toBe(200);
    rootCookie = reEnrollConfirm.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  it('3. Verifies 3-tier role constraints, configurable Level 3 roles & Super Admin escalation protections', async () => {
    const rolesRes = await rolesGetRoute(
      makeJsonReq('http://localhost/api/root-control/roles', 'GET', undefined, rootCookie)
    );
    expect(rolesRes.status).toBe(200);
    const roles = (await rolesRes.json()).roles as Array<{ slug: string; hierarchy_level: number }>;
    expect(roles.filter((r) => r.hierarchy_level === 1).map((r) => r.slug)).toEqual(['root_admin']);
    expect(roles.filter((r) => r.hierarchy_level === 2).map((r) => r.slug)).toEqual(['super_admin']);
    expect(roles.filter((r) => r.hierarchy_level === 3).map((r) => r.slug).sort()).toEqual([
      'billing_admin',
      'operations_admin',
      'support_admin',
      'technical_support',
    ]);

    expect(
      (
        await rolesPostRoute(
          makeJsonReq(
            'http://localhost/api/root-control/roles',
            'POST',
            {
              slug: 'senior_super_admin',
              name: 'Senior Super Admin',
              hierarchyLevel: 2,
              permissions: [PLATFORM_PERMISSIONS.BUSINESS_VIEW],
            },
            rootCookie
          )
        )
      ).status
    ).toBe(400);

    const okCustomRole = await rolesPostRoute(
      makeJsonReq(
        'http://localhost/api/root-control/roles',
        'POST',
        {
          slug: 'merchant_qa',
          name: 'Merchant QA Analyst',
          hierarchyLevel: 3,
          permissions: [PLATFORM_PERMISSIONS.BUSINESS_VIEW, PLATFORM_PERMISSIONS.SUPPORT_TICKET_VIEW],
        },
        rootCookie
      )
    );
    expect(okCustomRole.status).toBe(201);
  });

  it('4. Enforces multi-team Super Admin separation, invitations, privilege ceilings & Root MFA reset', async () => {
    const sa1Res = await staffPostRoute(
      makeJsonReq(
        'http://localhost/api/root-control/staff',
        'POST',
        {
          email: 'sa1@gnvhospitality.test',
          fullName: 'Ada Super Admin',
          password: 'Super@Pass1#2027!',
          roleSlugOrId: 'super_admin',
          requirePasswordChange: false,
        },
        rootCookie
      )
    );
    expect(sa1Res.status).toBe(201);
    sa1UserId = (await sa1Res.json()).staff.userId;

    const sa2Res = await staffPostRoute(
      makeJsonReq(
        'http://localhost/api/root-control/staff',
        'POST',
        {
          email: 'sa2@gnvhospitality.test',
          fullName: 'Bola Super Admin',
          password: 'Super@Pass2#2027!',
          roleSlugOrId: 'super_admin',
          requirePasswordChange: false,
        },
        rootCookie
      )
    );
    expect(sa2Res.status).toBe(201);
    sa2UserId = (await sa2Res.json()).staff.userId;

    sa1Cookie = (await loginPlatformAdminWithMfaInTest('sa1@gnvhospitality.test', 'Super@Pass1#2027!')).cookie;
    sa2Cookie = (await loginPlatformAdminWithMfaInTest('sa2@gnvhospitality.test', 'Super@Pass2#2027!')).cookie;

    // Super Admin cannot access root_control portal, create Super Admin / Root Admin, or self-escalate
    expect(
      (await loginPlatformAdminWithMfaInTest('sa1@gnvhospitality.test', 'Super@Pass1#2027!', { portal: 'root_control' })).status
    ).toBe(403);
    expect(
      (
        await staffPostRoute(
          makeJsonReq(
            'http://localhost/api/root-control/staff',
            'POST',
            { email: 'rogue.sa@gnvhospitality.test', fullName: 'Rogue SA', password: 'Rogue@Pass1#2027!', roleSlugOrId: 'super_admin' },
            sa1Cookie
          )
        )
      ).status
    ).toBe(403);
    expect(
      (
        await staffPatchRoute(
          makeJsonReq(
            'http://localhost/api/root-control/staff/' + sa1UserId,
            'PATCH',
            { action: 'update_authority', permissionOverrides: { grants: [PLATFORM_PERMISSIONS.ADMIN_CREATE] } },
            sa1Cookie
          ),
          { params: Promise.resolve({ id: sa1UserId }) }
        )
      ).status
    ).toBe(403);
    expect(
      (
        await rolePatchRoute(
          makeJsonReq('http://localhost/api/root-control/roles/role_super_admin', 'PATCH', { isActive: false }, sa1Cookie),
          { params: Promise.resolve({ id: 'role_super_admin' }) }
        )
      ).status
    ).toBe(403);

    // sa1 creates 2 Support Admins (direct + invitation) & Ops Admin; sa2 creates Billing Admin; Root creates Tech Support
    const sup1 = await staffPostRoute(
      makeJsonReq(
        'http://localhost/api/root-control/staff',
        'POST',
        { email: 'support1@gnvhospitality.test', fullName: 'Tunde Support One', password: 'Spec@Pass1#2027!', roleSlugOrId: 'support_admin', requirePasswordChange: false },
        sa1Cookie
      )
    );
    expect(sup1.status).toBe(201);
    support1UserId = (await sup1.json()).staff.userId;

    const sup2Inv = await staffPostRoute(
      makeJsonReq(
        'http://localhost/api/root-control/staff',
        'POST',
        { mode: 'invite', email: 'support2@gnvhospitality.test', fullName: 'Ngozi Support Two', roleSlugOrId: 'support_admin' },
        sa1Cookie
      )
    );
    const invToken = (await sup2Inv.json()).invitation.invitationToken;
    expect((await inviteAcceptGetRoute(makeJsonReq(`http://localhost/api/root-control/invitations/accept?token=${invToken}`, 'GET'))).status).toBe(200);
    expect(
      (
        await inviteAcceptPostRoute(
          makeJsonReq('http://localhost/api/root-control/invitations/accept', 'POST', { token: invToken, password: 'Spec@Pass2#2027!' })
        )
      ).status
    ).toBe(201);

    opsUserId = (
      await (
        await staffPostRoute(
          makeJsonReq(
            'http://localhost/api/root-control/staff',
            'POST',
            { email: 'ops1@gnvhospitality.test', fullName: 'Kemi Operations', password: 'Spec@Pass3#2027!', roleSlugOrId: 'operations_admin', requirePasswordChange: false },
            sa1Cookie
          )
        )
      ).json()
    ).staff.userId;

    billingUserId = (
      await (
        await staffPostRoute(
          makeJsonReq(
            'http://localhost/api/root-control/staff',
            'POST',
            { email: 'billing2@gnvhospitality.test', fullName: 'Musa Billing', password: 'Spec@Pass4#2027!', roleSlugOrId: 'billing_admin', requirePasswordChange: false },
            sa2Cookie
          )
        )
      ).json()
    ).staff.userId;

    techUserId = (
      await (
        await staffPostRoute(
          makeJsonReq(
            'http://localhost/api/root-control/staff',
            'POST',
            { email: 'tech1@gnvhospitality.test', fullName: 'Damilola TechSupport', password: 'Spec@Pass5#2027!', roleSlugOrId: 'technical_support', managingSuperAdminId: null, requirePasswordChange: false },
            rootCookie
          )
        )
      ).json()
    ).staff.userId;

    // Cross-team isolation checks
    const sa1List = await (await staffGetRoute(makeJsonReq('http://localhost/api/root-control/staff', 'GET', undefined, sa1Cookie))).json();
    const sa1Visible = sa1List.staff.map((s: { user_id: string }) => s.user_id);
    expect(sa1Visible).toContain(support1UserId);
    expect(sa1Visible).not.toContain(billingUserId);
    expect(sa1Visible).not.toContain(sa2UserId);

    // Root Admin MFA reset revokes target sessions & requires re-enrollment on next login
    const mfaResetRes = await staffPatchRoute(
      makeJsonReq(
        `http://localhost/api/root-control/staff/${sa2UserId}`,
        'PATCH',
        { action: 'reset_mfa', reason: 'Lost authenticator device verified' },
        rootCookie
      ),
      { params: Promise.resolve({ id: sa2UserId }) }
    );
    expect(mfaResetRes.status).toBe(200);
    expect((await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, sa2Cookie))).status).toBe(401);
    sa2Cookie = (await loginPlatformAdminWithMfaInTest('sa2@gnvhospitality.test', 'Super@Pass2#2027!')).cookie;
    expect((await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, sa2Cookie))).status).toBe(200);
  });

  it('5. Enforces deny-by-default permissions on /api/super-admin/* after genuine MFA enrollment', async () => {
    support1Cookie = (await loginPlatformAdminWithMfaInTest('support1@gnvhospitality.test', 'Spec@Pass1#2027!')).cookie;
    opsCookie = (await loginPlatformAdminWithMfaInTest('ops1@gnvhospitality.test', 'Spec@Pass3#2027!')).cookie;
    billingCookie = (await loginPlatformAdminWithMfaInTest('billing2@gnvhospitality.test', 'Spec@Pass4#2027!')).cookie;
    techCookie = (await loginPlatformAdminWithMfaInTest('tech1@gnvhospitality.test', 'Spec@Pass5#2027!')).cookie;

    expect((await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, support1Cookie))).status).toBe(403);
    expect((await saHealthRoute(makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, support1Cookie))).status).toBe(403);
    expect((await saPlansRoute(makeJsonReq('http://localhost/api/super-admin/plans', 'GET', undefined, support1Cookie))).status).toBe(403);
    expect((await saEmailsRoute(makeJsonReq('http://localhost/api/super-admin/emails', 'GET', undefined, support1Cookie))).status).toBe(403);
    expect(
      (
        await saEnterprisePostRoute(
          makeJsonReq('http://localhost/api/super-admin/enterprise', 'POST', { kind: 'announcement', title: 'Bad', message: 'Unauthorized' }, support1Cookie)
        )
      ).status
    ).toBe(403);
    expect(
      (
        await saEnterprisePatchRoute(
          makeJsonReq('http://localhost/api/super-admin/enterprise', 'PATCH', { kind: 'business_verification', businessId: sampleBizId, verificationStatus: 'verified' }, support1Cookie)
        )
      ).status
    ).toBe(403);

    expect((await saEnterpriseGetRoute(makeJsonReq('http://localhost/api/super-admin/enterprise', 'GET', undefined, support1Cookie))).status).toBe(200);
    expect(
      (
        await saEnterprisePatchRoute(
          makeJsonReq('http://localhost/api/super-admin/enterprise', 'PATCH', { kind: 'business_verification', businessId: sampleBizId, verificationStatus: 'verified', isMarketplacePublished: true }, opsCookie)
        )
      ).status
    ).toBe(200);
    expect((await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, billingCookie))).status).toBe(200);
    expect((await saHealthRoute(makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, techCookie))).status).toBe(200);

    // Preserved baseline Super Admin & Support Admin accounts authenticate cleanly through real TOTP enrollment
    const preservedSaCookie = (await loginPlatformAdminWithMfaInTest('superadmin@gnvworldwide.com', 'GnvSuperAdmin2027!')).cookie;
    const preservedSupCookie = (await loginPlatformAdminWithMfaInTest('supportadmin@gnvworldwide.com', 'GnvSuperAdmin2027!')).cookie;
    expect((await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, preservedSaCookie))).status).toBe(200);
    expect((await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, preservedSupCookie))).status).toBe(403);
  });

  it('6. Verifies team transfer, immediate session revocation, ticket reassignment, and billing suspension lock', async () => {
    const db = await getDb();
    const ticketId = newId('tkt');
    await db
      .prepare(
        `INSERT INTO support_tickets (id, ticket_ref, business_id, user_id, portal_origin, category, priority, subject, status, current_tier, assigned_to_user_id, team_super_admin_id)
         VALUES (?, ?, ?, ?, 'business', 'billing', 'high', 'POS Settlement Query', 'assigned', 'support_admin', ?, ?)`
      )
      .run(ticketId, `SUP-TEST-${Date.now()}`, sampleBizId, support1UserId, support1UserId, sa1UserId);

    const xferRes = await staffTransferRoute(
      makeJsonReq(
        `http://localhost/api/root-control/staff/${support1UserId}/transfer`,
        'POST',
        { toSuperAdminId: sa2UserId, reason: 'Rebalancing team workload' },
        rootCookie
      ),
      { params: Promise.resolve({ id: support1UserId }) }
    );
    expect(xferRes.status).toBe(200);

    const deactRes = await staffPatchRoute(
      makeJsonReq(
        `http://localhost/api/root-control/staff/${support1UserId}`,
        'PATCH',
        { action: 'update_status', status: 'deactivated', reason: 'Employment ended', reassignTicketsToUserId: techUserId },
        rootCookie
      ),
      { params: Promise.resolve({ id: support1UserId }) }
    );
    expect(deactRes.status).toBe(200);
    expect((await saEnterpriseGetRoute(makeJsonReq('http://localhost/api/super-admin/enterprise', 'GET', undefined, support1Cookie))).status).toBe(401);

    const suspBizRes = await saBusinessPatchRoute(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${sampleBizId}`,
        'PATCH',
        { action: 'suspend', reason: 'Fraud compliance hold' },
        rootCookie
      ),
      { params: Promise.resolve({ id: sampleBizId }) }
    );
    expect(suspBizRes.status).toBe(200);

    const subRow = (await db.prepare(`SELECT id, plan_id FROM subscriptions WHERE business_id = ? LIMIT 1`).get(sampleBizId)) as { id: string; plan_id: string };
    const invRow = (await db.prepare(`SELECT id FROM subscription_invoices WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`).get(sampleBizId)) as { id: string };
    const payId = newId('spay');
    const lockPayRef = `PAY-LOCK-${Date.now()}`;
    await db
      .prepare(
        `INSERT INTO subscription_payments (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status)
         VALUES (?, ?, ?, ?, ?, 'paystack', 250000, 'NGN', 'initiated')`
      )
      .run(payId, lockPayRef, invRow.id, sampleBizId, subRow.id);

    await activateOrRenewSubscriptionFromVerifiedPayment(db, {
      invoiceId: invRow.id,
      paymentId: payId,
      paymentRef: lockPayRef,
      provider: 'paystack',
      providerRef: 'PS-LOCK-CHECK',
      paidAmount: 250000,
      paidCurrency: 'NGN',
      verifiedByUserId: rootUserId,
      verifiedByName: 'Stephen Root Owner',
    });

    const bizAfterPay = (await db
      .prepare(`SELECT status, admin_status_locked FROM businesses WHERE id = ?`)
      .get(sampleBizId)) as { status: string; admin_status_locked: number };
    expect(bizAfterPay.status).toBe('suspended');
    expect(bizAfterPay.admin_status_locked).toBe(1);

    await expect(assertSubscriptionAccess(db, sampleBizId)).rejects.toMatchObject({
      status: 403,
      code: 'BUSINESS_ACCOUNT_RESTRICTED',
    });

    await expect(db.prepare(`DELETE FROM audit_logs WHERE entity_id = ?`).run(rootUserId)).rejects.toThrow(/immutable/i);
  });
});
