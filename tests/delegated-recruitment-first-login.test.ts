import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-delegated-workforce-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'test_auth_secret_delegated_workforce_987654321';

import { PERMISSIONS, RECRUITMENT_PERMISSION_CONTROLS } from '@/lib/auth/permissions';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';
import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { setWorkforceTestObserver } from '@/lib/domain/workforce';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as authMeRoute } from '@/app/api/auth/me/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { POST as resetPasswordRoute } from '@/app/api/auth/reset-password/route';
import { POST as acceptInvitePostRoute } from '@/app/api/auth/accept-invite/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { GET as ceoOverviewRoute } from '@/app/api/ceo/overview/route';
import { POST as createBranchRoute } from '@/app/api/manager/branches/route';
import { POST as createDeptRoute } from '@/app/api/manager/departments/route';
import {
  GET as managerEmpGetRoute,
  POST as managerEmpPostRoute,
  PATCH as managerEmpPatchRoute,
} from '@/app/api/manager/employees/route';
import { POST as managerInvitePostRoute } from '@/app/api/manager/employees/invitations/route';
import { POST as managerRidersPostRoute } from '@/app/api/manager/delivery/riders/route';
import { GET as riderWorkspaceRoute } from '@/app/api/rider/workspace/route';
import { GET as managerOverviewRoute } from '@/app/api/manager/overview/route';
import { GET as staffWorkspaceRoute } from '@/app/api/staff/workspace/route';
import { GET as accountantDashboardRoute } from '@/app/api/accountant/dashboard/route';
import { GET as notificationsGetRoute } from '@/app/api/notifications/route';
import { GET as supportGetRoute, POST as supportPostRoute } from '@/app/api/support/route';
import { POST as uploadPostRoute } from '@/app/api/upload/route';
import { WorkforceManagementPanel } from '@/components/workforce/WorkforceManagementPanel';
import { setOtpTestObserver } from '@/lib/auth/otp';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function loginAs(email: string, password: string, portal?: 'customer' | 'staff' | 'ceo') {
  const res = await loginRoute(
    makeJsonReq('http://localhost/api/auth/login', 'POST', {
      email,
      password,
      ...(portal ? { portal } : {}),
    })
  );
  const cookie = res.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  const body = await res.json();
  return { status: res.status, cookie, body };
}

describe('Delegated Workforce Recruitment & Mandatory First-Login Password Activation', () => {
  let superAdminCookie = '';
  let ceoCookie = '';
  let ceoUserId = '';
  let bizId = '';
  let branchAId = '';
  let branchBId = '';
  let deptAId = '';
  let deptBId = '';

  let rivalCeoCookie = '';
  let rivalBranchId = '';

  let managerAEmpId = '';
  let managerAUserId = '';
  let managerACookie = '';
  const managerAEmail = 'mgr.a@regentpalace.test';
  const managerATempPw = 'TempMgrPass!123';
  const managerANewPw = 'FinalMgrPass!456';

  let lastInviteUrl = '';
  let lastResetOtp = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);
    setWorkforceTestObserver({
      onInviteToken: ({ rawToken }) => {
        if (rawToken) lastInviteUrl = `http://localhost/accept-invite?token=${encodeURIComponent(rawToken)}`;
      },
    });
    setOtpTestObserver((evt) => {
      if (evt.purpose === 'reset_password' && evt.code) lastResetOtp = evt.code;
    });

    const sa = await loginPlatformAdminWithMfaInTest('superadmin@gnvworldwide.com', 'GnvSuperAdmin2027!');
    expect(sa.status).toBe(200);
    superAdminCookie = sa.cookie;

    // Register primary tenant on Enterprise (30 seats) so all 8 controls + seat tests have headroom
    const reg = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Regent Palace Hotels',
        category: 'Hotels',
        address: '10 Victoria Island',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Chief Adaora Regent',
        ownerEmail: 'ceo@regentpalace.test',
        ownerPhone: '+2348091112233',
        ownerPassword: 'CeoPassword123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'enterprise',
        requireEmailVerification: false,
      })
    );
    expect(reg.status).toBe(201);
    const regJson = await reg.json();
    bizId = regJson.business.id;
    branchAId = regJson.business.primaryBranchId;

    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@regentpalace.test'`).run();
    const actBiz = await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizId}`,
        'PATCH',
        { action: 'activate', planCode: 'enterprise', extendDays: 365, reason: 'Delegated workforce test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizId }) }
    );
    expect(actBiz.status).toBe(200);

    const ceoLogin = await loginAs('ceo@regentpalace.test', 'CeoPassword123!', 'ceo');
    expect(ceoLogin.status).toBe(200);
    ceoCookie = ceoLogin.cookie;
    ceoUserId = String(ceoLogin.body.user.id);

    // Create Branch B and departments
    const brB = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        { name: 'Abuja Wing', code: 'ABJ', address: '12 Maitama', city: 'Abuja', state: 'FCT', country: 'Nigeria' },
        ceoCookie
      )
    );
    expect(brB.status).toBe(201);
    branchBId = (await brB.json()).id;

    const dA = await createDeptRoute(
      makeJsonReq(
        'http://localhost/api/manager/departments',
        'POST',
        { branchId: branchAId, name: 'Front Desk A', type: 'reception' },
        ceoCookie
      )
    );
    expect(dA.status).toBe(201);
    deptAId = (await dA.json()).id;

    const dB = await createDeptRoute(
      makeJsonReq(
        'http://localhost/api/manager/departments',
        'POST',
        { branchId: branchBId, name: 'Bar Wing B', type: 'bar' },
        ceoCookie
      )
    );
    expect(dB.status).toBe(201);
    deptBId = (await dB.json()).id;

    // Rival tenant for cross-business checks
    const rivalReg = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Rival Lagoon Suites',
        category: 'Hotels',
        address: '44 Ikoyi',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Rival Owner',
        ownerEmail: 'ceo@rivallagoon.test',
        ownerPhone: '+2348094445566',
        ownerPassword: 'RivalPassword123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'essential',
        requireEmailVerification: false,
      })
    );
    expect(rivalReg.status).toBe(201);
    const rivalJson = await rivalReg.json();
    const rivalBizId = rivalJson.business.id;
    rivalBranchId = rivalJson.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@rivallagoon.test'`).run();
    const actRival = await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${rivalBizId}`,
        'PATCH',
        { action: 'activate', planCode: 'essential', extendDays: 365, reason: 'Rival quota test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: rivalBizId }) }
    );
    expect(actRival.status).toBe(200);
    rivalCeoCookie = (await loginAs('ceo@rivallagoon.test', 'RivalPassword123!', 'ceo')).cookie;
  });

  afterAll(async () => {
    setWorkforceTestObserver(null);
    setOtpTestObserver(null);
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1. Enforces mandatory temporary password creation, fail-closed portal/API lockdown, and clean first-login activation', async () => {
    const createMgr = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ada Manager',
          email: managerAEmail,
          phone: '+2348090001111',
          temporaryPassword: managerATempPw,
          role: 'branch_manager',
          branchId: branchAId,
          delegatedBranchIds: [branchBId],
        },
        ceoCookie
      )
    );
    expect(createMgr.status).toBe(201);
    const createdJson = await createMgr.json();
    managerAEmpId = createdJson.id;
    managerAUserId = createdJson.userId;
    expect(createdJson.mustChangePassword).toBe(true);
    expect(createdJson.createdByUserId).toBe(ceoUserId);
    expect(JSON.stringify(createdJson)).not.toContain(managerATempPw);

    const db = await getDb();
    const userRow = (await db
      .prepare(`SELECT must_change_password, password_hash FROM users WHERE id = ?`)
      .get(managerAUserId)) as { must_change_password: number; password_hash: string };
    expect(userRow.must_change_password).toBe(1);
    expect(userRow.password_hash).not.toContain(managerATempPw);

    // Portal path helper must always send mustChangePassword sessions to /change-password
    expect(resolveAuthorizedPortalPath({ portalType: 'ceo', role: 'ceo', mustChangePassword: true })).toBe('/change-password');
    expect(resolveAuthorizedPortalPath({ portalType: 'staff', role: 'branch_manager', mustChangePassword: true })).toBe('/change-password');
    expect(resolveAuthorizedPortalPath({ portalType: 'staff', role: 'waiter', mustChangePassword: false })).toBe('/staff');

    // Login with temporary password must return requiresPasswordChange & redirectTo=/change-password
    const tempLogin = await loginAs(managerAEmail, managerATempPw, 'staff');
    expect(tempLogin.status).toBe(200);
    expect(tempLogin.body.requiresPasswordChange).toBe(true);
    expect(tempLogin.body.redirectTo).toBe('/change-password');
    expect(tempLogin.body.authorizedPortal).toBe('/manager');
    const preActivationCookie = tempLogin.cookie;

    // /api/auth/me redacts business & branch while exposing mustChangePassword
    const meRes = await authMeRoute(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, preActivationCookie));
    expect(meRes.status).toBe(200);
    const meJson = await meRes.json();
    expect(meJson.requiresPasswordChange).toBe(true);
    expect(meJson.user.mustChangePassword).toBe(true);
    expect(meJson.business).toBeNull();
    expect(meJson.branch).toBeNull();

    // Direct API bypass attempts across operational & portal endpoints must fail closed (403 PASSWORD_CHANGE_REQUIRED)
    for (const [label, fn, url, method, body] of [
      ['manager overview', managerOverviewRoute, 'http://localhost/api/manager/overview', 'GET', undefined],
      ['ceo overview', ceoOverviewRoute, 'http://localhost/api/ceo/overview', 'GET', undefined],
      ['staff workspace', staffWorkspaceRoute, 'http://localhost/api/staff/workspace', 'GET', undefined],
      ['accountant dashboard', accountantDashboardRoute, 'http://localhost/api/accountant/dashboard', 'GET', undefined],
      ['notifications', notificationsGetRoute, 'http://localhost/api/notifications', 'GET', undefined],
      ['support post', supportPostRoute, 'http://localhost/api/support', 'POST', { subject: 'x', message: 'y' }],
    ] as const) {
      const blocked = await fn(makeJsonReq(url, method, body, preActivationCookie));
      expect(blocked.status, `${label} must be blocked before password change`).toBe(403);
      expect((await blocked.json()).code).toBe('PASSWORD_CHANGE_REQUIRED');
    }

    // GET /api/support must not expose tenant tickets while mustChangePassword is active
    const supGet = await supportGetRoute(makeJsonReq('http://localhost/api/support', 'GET', undefined, preActivationCookie));
    expect(supGet.status).toBe(200);
    expect((await supGet.json()).tickets).toEqual([]);

    // POST /api/upload must reject unactivated session
    const fd = new FormData();
    fd.append('file', new File(['abc'], 'proof.png', { type: 'image/png' }));
    const upRes = await uploadPostRoute(
      new NextRequest('http://localhost/api/upload', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${preActivationCookie}` },
        body: fd,
      })
    );
    expect(upRes.status).toBe(403);

    // Reject wrong current password, password reuse, and mismatched confirmation
    const wrongCur = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'WrongTempPassword!', newPassword: managerANewPw, confirmPassword: managerANewPw },
        preActivationCookie
      )
    );
    expect(wrongCur.status).toBe(401);

    const reusePw = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: managerATempPw, newPassword: managerATempPw, confirmPassword: managerATempPw },
        preActivationCookie
      )
    );
    expect(reusePw.status).toBe(400);
    expect((await reusePw.json()).code).toBe('PASSWORD_REUSE_REJECTED');

    // Valid password change activates account, issues fresh session, revokes pre-activation cookie
    const changeOk = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: managerATempPw, newPassword: managerANewPw, confirmPassword: managerANewPw },
        preActivationCookie
      )
    );
    expect(changeOk.status).toBe(200);
    const changeJson = await changeOk.json();
    expect(changeJson.requiresPasswordChange).toBe(false);
    expect(changeJson.activated).toBe(true);
    expect(changeJson.redirectTo).toBe('/manager');
    managerACookie = changeOk.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(managerACookie).toBeTruthy();

    // Old temporary cookie must now be revoked (401)
    const oldSessionRes = await managerOverviewRoute(
      makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, preActivationCookie)
    );
    expect(oldSessionRes.status).toBe(401);

    // Fresh activated session accesses /api/manager/overview
    const mgrOv = await managerOverviewRoute(
      makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, managerACookie)
    );
    expect(mgrOv.status).toBe(200);

    const empRow = (await db
      .prepare(`SELECT activated_at, created_by_user_id FROM employees WHERE id = ?`)
      .get(managerAEmpId)) as { activated_at: string | null; created_by_user_id: string | null };
    expect(empRow.activated_at).toBeTruthy();
    expect(empRow.created_by_user_id).toBe(ceoUserId);
  });

  it('2. Supports independent toggling of all 8 granular manager recruitment permissions with strict server enforcement', async () => {
    const db = await getDb();
    let targetStaffId = '';
    const targetStaffEmail = 'recruited.reception@regentpalace.test';
    const targetStaffTempPw = 'StaffTemp!2026';

    const setManagerRevokes = async (revokes: string[], grants: string[] = []) => {
      const r = await managerEmpPatchRoute(
        makeJsonReq(
          'http://localhost/api/manager/employees',
          'PATCH',
          {
            id: managerAEmpId,
            permissionOverrides: { grants, revokes },
          },
          ceoCookie
        )
      );
      expect(r.status).toBe(200);
      // Refresh manager session cleanly since permission edits revoke active sessions
      managerACookie = (await loginAs(managerAEmail, managerANewPw, 'staff')).cookie;
    };

    // A) Revoke CREATE_EMPLOYEE -> POST /api/manager/employees returns 403
    await setManagerRevokes([PERMISSIONS.CREATE_EMPLOYEE]);
    const blockedCreate = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ngozi Front Desk',
          email: targetStaffEmail,
          temporaryPassword: targetStaffTempPw,
          role: 'receptionist',
          branchId: branchAId,
          departmentId: deptAId,
        },
        managerACookie
      )
    );
    expect(blockedCreate.status).toBe(403);
    expect((await blockedCreate.json()).code).toBe('FORBIDDEN_PERMISSION');

    // Re-enable CREATE_EMPLOYEE, disable ASSIGN_EMPLOYEE_DEPARTMENT -> creating with departmentId returns 403
    await setManagerRevokes([PERMISSIONS.ASSIGN_EMPLOYEE_DEPARTMENT]);
    const blockedDeptAssign = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ngozi Front Desk',
          email: targetStaffEmail,
          temporaryPassword: targetStaffTempPw,
          role: 'receptionist',
          branchId: branchAId,
          departmentId: deptAId,
        },
        managerACookie
      )
    );
    expect(blockedDeptAssign.status).toBe(403);

    // Re-enable CREATE_EMPLOYEE + ASSIGN_EMPLOYEE_DEPARTMENT, disable ASSIGN_EMPLOYEE_BRANCH -> creating in Branch B returns 403
    await setManagerRevokes([PERMISSIONS.ASSIGN_EMPLOYEE_BRANCH]);
    const blockedBranchAssign = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Kemi Wing B',
          email: 'kemi.wingb@regentpalace.test',
          temporaryPassword: targetStaffTempPw,
          role: 'bar',
          branchId: branchBId,
          departmentId: deptBId,
        },
        managerACookie
      )
    );
    expect(blockedBranchAssign.status).toBe(403);

    // Restore defaults (all except ARCHIVE_EMPLOYEE) -> Manager A creates target receptionist cleanly
    await setManagerRevokes([]);
    const okCreate = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ngozi Front Desk',
          email: targetStaffEmail,
          temporaryPassword: targetStaffTempPw,
          role: 'receptionist',
          branchId: branchAId,
          departmentId: deptAId,
        },
        managerACookie
      )
    );
    expect(okCreate.status).toBe(201);
    const createdStaff = await okCreate.json();
    targetStaffId = createdStaff.id;
    expect(createdStaff.mustChangePassword).toBe(true);
    expect(createdStaff.createdByUserId).toBe(managerAUserId);

    // B) INVITE_EMPLOYEE toggle
    await setManagerRevokes([PERMISSIONS.INVITE_EMPLOYEE]);
    const blockedInvite = await managerInvitePostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees/invitations',
        'POST',
        {
          fullName: 'Seyi Invited',
          email: 'seyi.invited@regentpalace.test',
          role: 'waiter',
          branchId: branchAId,
          departmentId: deptAId,
        },
        managerACookie
      )
    );
    expect(blockedInvite.status).toBe(403);

    await setManagerRevokes([]);
    const okInvite = await managerInvitePostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees/invitations',
        'POST',
        {
          fullName: 'Seyi Invited',
          email: 'seyi.invited@regentpalace.test',
          role: 'waiter',
          branchId: branchAId,
          departmentId: deptAId,
        },
        managerACookie
      )
    );
    expect(okInvite.status).toBe(201);
    expect(lastInviteUrl).toContain('token=');
    const invToken = new URL(lastInviteUrl).searchParams.get('token') || '';
    const acceptRes = await acceptInvitePostRoute(
      makeJsonReq('http://localhost/api/auth/accept-invite', 'POST', {
        token: invToken,
        password: 'InvitedPass!789',
      })
    );
    expect(acceptRes.status).toBe(200);
    const invEmp = (await db
      .prepare(`SELECT created_by_user_id, activated_at FROM employees WHERE user_id = (SELECT id FROM users WHERE email = 'seyi.invited@regentpalace.test')`)
      .get()) as { created_by_user_id: string | null; activated_at: string | null };
    expect(invEmp.created_by_user_id).toBe(managerAUserId);
    expect(invEmp.activated_at).toBeTruthy();

    // C) EDIT_EMPLOYEE toggle (without blocking SUSPEND_EMPLOYEE!)
    await setManagerRevokes([PERMISSIONS.EDIT_EMPLOYEE]);
    const blockedEdit = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: targetStaffId, fullName: 'Ngozi Updated Name' },
        managerACookie
      )
    );
    expect(blockedEdit.status).toBe(403);

    // Suspending must STILL work while EDIT_EMPLOYEE is disabled!
    const okSuspendWhileNoEdit = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: targetStaffId, status: 'suspended', reason: 'Shift review' },
        managerACookie
      )
    );
    expect(okSuspendWhileNoEdit.status).toBe(200);

    // D) REACTIVATE_EMPLOYEE toggle
    await setManagerRevokes([PERMISSIONS.REACTIVATE_EMPLOYEE]);
    const blockedReactivate = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: targetStaffId, status: 'active', reason: 'Try reactivate' },
        managerACookie
      )
    );
    expect(blockedReactivate.status).toBe(403);

    await setManagerRevokes([]);
    const okReactivate = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: targetStaffId, status: 'active', reason: 'Cleared' },
        managerACookie
      )
    );
    expect(okReactivate.status).toBe(200);

    // E) SUSPEND_EMPLOYEE toggle
    await setManagerRevokes([PERMISSIONS.SUSPEND_EMPLOYEE]);
    const blockedSuspend = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: targetStaffId, status: 'suspended', reason: 'No perm' },
        managerACookie
      )
    );
    expect(blockedSuspend.status).toBe(403);

    // F) ARCHIVE_EMPLOYEE toggle (off by default on branch_manager -> 403; grant -> 200)
    await setManagerRevokes([]);
    const blockedArchive = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: targetStaffId, status: 'archived', reason: 'Leaving' },
        managerACookie
      )
    );
    expect(blockedArchive.status).toBe(403);

    await setManagerRevokes([], [PERMISSIONS.ARCHIVE_EMPLOYEE]);
    const okArchive = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: targetStaffId, status: 'archived', reason: 'Offboarded' },
        managerACookie
      )
    );
    expect(okArchive.status).toBe(200);

    // Reactivate for downstream staff login & OTP checks
    const okRestore = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: targetStaffId, status: 'active', reason: 'Restored for activation check' },
        managerACookie
      )
    );
    expect(okRestore.status).toBe(200);

    // Verify staff recruited by manager must change temp password on first login
    const staffLogin = await loginAs(targetStaffEmail, targetStaffTempPw, 'staff');
    expect(staffLogin.status).toBe(200);
    expect(staffLogin.body.redirectTo).toBe('/change-password');
    expect((await staffWorkspaceRoute(makeJsonReq('http://localhost/api/staff/workspace', 'GET', undefined, staffLogin.cookie))).status).toBe(403);

    const staffChanged = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: targetStaffTempPw, newPassword: 'StaffFinal!789', confirmPassword: 'StaffFinal!789' },
        staffLogin.cookie
      )
    );
    expect(staffChanged.status).toBe(200);
    const staffActiveCookie = staffChanged.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect((await staffWorkspaceRoute(makeJsonReq('http://localhost/api/staff/workspace', 'GET', undefined, staffActiveCookie))).status).toBe(200);
  });

  it('3. Enforces role/branch/self/cross-tenant isolation, forgot-temp-password recovery, CEO oversight & seat quotas', async () => {
    // Manager cannot create CEO, any manager role, or escalate permissions, modify self, or target rival tenant
    for (const badRole of ['ceo', 'manager', 'branch_manager', 'delivery_manager', 'super_admin']) {
      const res = await managerEmpPostRoute(
        makeJsonReq(
          'http://localhost/api/manager/employees',
          'POST',
          {
            fullName: 'Bad Escalation',
            email: `bad.${badRole}@regentpalace.test`,
            temporaryPassword: 'TempBad!123',
            role: badRole,
            branchId: branchAId,
          },
          managerACookie
        )
      );
      expect(res.status, `Branch manager creating ${badRole} must be rejected`).toBe(403);
    }

    // Even a company-wide General Manager ('manager') created by CEO cannot create branch_manager/delivery_manager/manager/ceo
    const gmCreate = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Kola General Manager',
          email: 'gm.kola@regentpalace.test',
          temporaryPassword: 'GmTemp!1234',
          role: 'manager',
          branchId: branchAId,
        },
        ceoCookie
      )
    );
    expect(gmCreate.status).toBe(201);
    const gmPre = await loginAs('gm.kola@regentpalace.test', 'GmTemp!1234', 'staff');
    expect(gmPre.status).toBe(200);
    expect(gmPre.body.redirectTo).toBe('/change-password');
    const gmChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'GmTemp!1234', newPassword: 'GmFinal!5678', confirmPassword: 'GmFinal!5678' },
        gmPre.cookie
      )
    );
    expect(gmChg.status).toBe(200);
    const gmActiveCookie = gmChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    for (const forbiddenMgrRole of ['ceo', 'manager', 'branch_manager', 'delivery_manager']) {
      const gmAttempt = await managerEmpPostRoute(
        makeJsonReq(
          'http://localhost/api/manager/employees',
          'POST',
          {
            fullName: 'Illegal Sub Manager',
            email: `illegal.${forbiddenMgrRole}@regentpalace.test`,
            temporaryPassword: 'SubTemp!123',
            role: forbiddenMgrRole,
            branchId: branchAId,
          },
          gmActiveCookie
        )
      );
      expect(gmAttempt.status, `General Manager creating ${forbiddenMgrRole} must be rejected`).toBe(403);
    }

    // Operational General Manager creates a business-owned rider via /api/manager/delivery/riders; requires first-login password change
    const riderCreateRes = await managerRidersPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'POST',
        {
          fullName: 'Yusuf Express Rider',
          phone: '+2348095556677',
          email: 'yusuf.rider@regentpalace.test',
          password: 'RiderTemp!123',
          branchId: branchAId,
          vehicleType: 'motorcycle',
        },
        gmActiveCookie
      )
    );
    expect(riderCreateRes.status).toBe(201);
    const riderPreLogin = await loginAs('yusuf.rider@regentpalace.test', 'RiderTemp!123', 'staff');
    expect(riderPreLogin.status).toBe(200);
    expect(riderPreLogin.body.redirectTo).toBe('/change-password');
    expect((await riderWorkspaceRoute(makeJsonReq('http://localhost/api/rider/workspace', 'GET', undefined, riderPreLogin.cookie))).status).toBe(403);
    const riderChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'RiderTemp!123', newPassword: 'RiderFinal!456', confirmPassword: 'RiderFinal!456' },
        riderPreLogin.cookie
      )
    );
    expect(riderChg.status).toBe(200);
    expect((await riderChg.json()).redirectTo).toBe('/rider');
    const riderActiveCookie = riderChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect((await riderWorkspaceRoute(makeJsonReq('http://localhost/api/rider/workspace', 'GET', undefined, riderActiveCookie))).status).toBe(200);

    // Manager cannot modify self
    const selfMod = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: managerAEmpId, role: 'manager' },
        managerACookie
      )
    );
    expect(selfMod.status).toBe(403);

    // Manager cannot recruit into foreign business branch
    const foreignBranchAttempt = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Foreign Staff',
          email: 'foreign@regentpalace.test',
          temporaryPassword: 'TempBad!123',
          role: 'waiter',
          branchId: rivalBranchId,
        },
        managerACookie
      )
    );
    expect(foreignBranchAttempt.status).toBe(403);

    // Forgot-temporary-password OTP recovery clears must_change_password & activates employee cleanly
    const cashierEmail = 'cashier.otp@regentpalace.test';
    const createCashier = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Bola Cashier',
          email: cashierEmail,
          temporaryPassword: 'ForgottenTemp!123',
          role: 'cashier',
          branchId: branchAId,
          departmentId: deptAId,
        },
        managerACookie
      )
    );
    expect(createCashier.status).toBe(201);

    const forgotRes = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', { action: 'request', email: cashierEmail })
    );
    expect(forgotRes.status).toBe(200);
    expect(lastResetOtp).toHaveLength(6);

    const resetRes = await resetPasswordRoute(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        email: cashierEmail,
        code: lastResetOtp,
        newPassword: 'RecoveredCashier!999',
        confirmPassword: 'RecoveredCashier!999',
      })
    );
    expect(resetRes.status).toBe(200);

    const postResetLogin = await loginAs(cashierEmail, 'RecoveredCashier!999', 'staff');
    expect(postResetLogin.status).toBe(200);
    expect(postResetLogin.body.requiresPasswordChange).toBe(false);
    expect(postResetLogin.body.redirectTo).toBe('/staff');

    // CEO Overview contains manager recruitment notifications & audit feed, and GET employees lists attribution
    const ceoOvRes = await ceoOverviewRoute(makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, ceoCookie));
    expect(ceoOvRes.status).toBe(200);
    const ceoOvJson = await ceoOvRes.json();
    expect(Array.isArray(ceoOvJson.workforceNotifications)).toBe(true);
    expect(ceoOvJson.workforceNotifications.length).toBeGreaterThanOrEqual(3);
    expect(Array.isArray(ceoOvJson.workforceActivity)).toBe(true);
    expect(ceoOvJson.workforceActivity.some((a: { action: string }) => a.action === 'employee_created')).toBe(true);

    const empListRes = await managerEmpGetRoute(makeJsonReq('http://localhost/api/manager/employees', 'GET', undefined, ceoCookie));
    expect(empListRes.status).toBe(200);
    const empListJson = await empListRes.json();
    const cashierRow = empListJson.employees.find((e: { email: string }) => e.email === cashierEmail);
    expect(cashierRow.createdByName).toBe('Ada Manager');
    expect(cashierRow.mustChangePassword).toBe(false);
    expect(cashierRow.activatedAt).toBeTruthy();

    // Concurrent subscription seat enforcement on rival Essential business (max 3 seats)
    const concurrentReqs = Array.from({ length: 5 }, (_, idx) =>
      managerEmpPostRoute(
        makeJsonReq(
          'http://localhost/api/manager/employees',
          'POST',
          {
            fullName: `Seat Race ${idx}`,
            email: `race.${idx}@rivallagoon.test`,
            temporaryPassword: 'TempRace!123',
            role: 'waiter',
            branchId: rivalBranchId,
          },
          rivalCeoCookie
        )
      )
    );
    const raceResults = await Promise.all(concurrentReqs);
    const okCount = raceResults.filter((r) => r.status === 201).length;
    const rejectedCount = raceResults.filter((r) => r.status !== 201).length;
    expect(okCount).toBe(3);
    expect(rejectedCount).toBe(2);
  });

  it('4. Renders Temporary Password & 8 Manager Recruitment controls in UI and verifies migration 023 SQL safety', async () => {
    const html = renderToStaticMarkup(
      React.createElement(WorkforceManagementPanel, {
        isCeo: true,
        callerUserId: ceoUserId,
        callerRole: 'ceo',
        callerPermissions: Object.values(PERMISSIONS),
        branches: [{ id: branchAId, name: 'Main Branch', code: 'MAIN', status: 'active' }],
        departments: [{ id: deptAId, name: 'Front Desk', type: 'reception', branch_id: branchAId, branch_name: 'Main Branch', is_active: 1 }],
        initialEmployees: [],
      })
    );
    expect(html).toContain('Create Employee Account');
    expect(html).toContain('Invite by Email');
    expect(RECRUITMENT_PERMISSION_CONTROLS).toHaveLength(8);

    const migSql = fs.readFileSync(
      path.join(process.cwd(), 'supabase', 'migrations', '023_delegated_workforce_and_first_login_password.sql'),
      'utf8'
    );
    expect(migSql).toContain('BEGIN;');
    expect(migSql).toContain('COMMIT;');
    expect(migSql).toContain('must_change_password');
    expect(migSql).toContain('password_changed_at');
    expect(migSql).toContain('created_by_user_id');
    expect(migSql).toContain('activated_at');
    expect(migSql).toContain('idx_employees_created_by_user');
  });
});
