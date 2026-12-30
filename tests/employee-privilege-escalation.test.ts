import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-c1-emp-priv-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.CRON_SECRET = 'test_cron_secret_9876543210_abcdef_strong';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { hashPassword } from '@/lib/auth/crypto';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { hasPermission, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { GET as authMeGet } from '@/app/api/auth/me/route';
import { GET as staffWorkspaceGet } from '@/app/api/staff/workspace/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import {
  GET as managerEmpGet,
  PATCH as managerEmpPatch,
  POST as managerEmpPost,
} from '@/app/api/manager/employees/route';
import { PATCH as managerSettingsPatch } from '@/app/api/manager/settings/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('C-1 Security Remediation: Employee Management Privilege Escalation', () => {
  let superAdminCookie = '';

  let bizAId = '';
  let bizABranch1Id = '';
  let bizABranch2Id = '';
  let bizADept1Id = '';
  let bizACeoCookie = '';
  let bizACeoEmpId = '';

  let bizAManagerCookie = '';
  let bizAManagerEmpId = '';

  let bizABranch1MgrCookie = '';
  let bizABranch1MgrEmpId = '';

  let bizABranch1WaiterEmpId = '';
  let bizABranch1WaiterUserId = '';
  let bizABranch2WaiterEmpId = '';

  let bizBId = '';
  let bizBBranchId = '';
  let bizBWaiterEmpId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;
    expect(superAdminCookie).toBeTruthy();

    // Register Business A
    const regA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Emerald Crest Hotels',
        category: 'Hotels',
        businessEmail: 'info@emeraldcrest.test',
        phone: '+2348031110001',
        address: '10 Victoria Island',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Chief Emeka Okafor',
        ownerEmail: 'ceo@emeraldcrest.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regA.status).toBe(201);
    const jsonA = await regA.json();
    bizAId = jsonA.business.id;
    bizABranch1Id = jsonA.business.primaryBranchId;

    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@emeraldcrest.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizAId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'C-1 security test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizAId }) }
    );

    const ceoALogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@emeraldcrest.test',
        password: 'Password123!',
      })
    );
    bizACeoCookie = ceoALogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(bizACeoCookie).toBeTruthy();

    const ceoARow = (await db
      .prepare(`SELECT id FROM employees WHERE business_id = ? AND role = 'ceo' LIMIT 1`)
      .get(bizAId)) as { id: string };
    bizACeoEmpId = ceoARow.id;

    // Seed Branch 2 in Business A and lookup Branch 1 dept
    bizABranch2Id = newId('brn');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country)
         VALUES (?, ?, 'Abuja Annex', 'ABJ-02', '20 Maitama Crescent', 'Abuja', 'FCT', 'Nigeria')`
      )
      .run(bizABranch2Id, bizAId);

    const dept1 = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? LIMIT 1`)
      .get(bizAId, bizABranch1Id)) as { id: string };
    bizADept1Id = dept1.id;

    // CEO creates a General Manager
    const createMgr = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ada General Manager',
          email: 'gm@emeraldcrest.test',
          password: 'Password123!',
          role: 'manager',
          branchId: bizABranch1Id,
        },
        bizACeoCookie
      )
    );
    expect(createMgr.status).toBe(201);
    bizAManagerEmpId = (await createMgr.json()).id;

    const mgrLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'gm@emeraldcrest.test',
        password: 'Password123!',
      })
    );
    const mgrChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        mgrLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    bizAManagerCookie = mgrChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(bizAManagerCookie).toBeTruthy();

    // CEO creates a Branch Manager for Branch 1
    const createBm = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Bola Branch One',
          email: 'bm1@emeraldcrest.test',
          password: 'Password123!',
          role: 'branch_manager',
          branchId: bizABranch1Id,
        },
        bizACeoCookie
      )
    );
    expect(createBm.status).toBe(201);
    bizABranch1MgrEmpId = (await createBm.json()).id;

    const bmLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'bm1@emeraldcrest.test',
        password: 'Password123!',
      })
    );
    const bmChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        bmLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    bizABranch1MgrCookie = bmChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(bizABranch1MgrCookie).toBeTruthy();

    // CEO creates waiters in Branch 1 and Branch 2
    const w1Res = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Waiter Branch One',
          email: 'waiter1@emeraldcrest.test',
          password: 'Password123!',
          role: 'waiter',
          branchId: bizABranch1Id,
          departmentId: bizADept1Id,
        },
        bizACeoCookie
      )
    );
    expect(w1Res.status).toBe(201);
    const w1Json = await w1Res.json();
    bizABranch1WaiterEmpId = w1Json.id;
    bizABranch1WaiterUserId = w1Json.userId;

    const w2Res = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Waiter Branch Two',
          email: 'waiter2@emeraldcrest.test',
          password: 'Password123!',
          role: 'waiter',
          branchId: bizABranch2Id,
        },
        bizACeoCookie
      )
    );
    expect(w2Res.status).toBe(201);
    bizABranch2WaiterEmpId = (await w2Res.json()).id;

    // Register Business B for cross-tenant isolation tests
    const regB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Atlantis Lounge',
        category: 'Restaurants',
        businessEmail: 'hello@atlantis.test',
        phone: '+2348099990002',
        address: '42 Marina Road',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Tunde Bello',
        ownerEmail: 'ceo@atlantis.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regB.status).toBe(201);
    const jsonB = await regB.json();
    bizBId = jsonB.business.id;
    bizBBranchId = jsonB.business.primaryBranchId;

    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@atlantis.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizBId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'C-1 cross-tenant target' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizBId }) }
    );

    const ceoBLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@atlantis.test',
        password: 'Password123!',
      })
    );
    const ceoBCookie = ceoBLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    const wBRes = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Atlantis Waiter',
          email: 'waiter@atlantis.test',
          password: 'Password123!',
          role: 'waiter',
          branchId: bizBBranchId,
        },
        ceoBCookie
      )
    );
    expect(wBRes.status).toBe(201);
    bizBWaiterEmpId = (await wBRes.json()).id;
  });

  afterAll(async () => {
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
  });

  it('1. Manager attempting to create a CEO account fails with 403', async () => {
    const res = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Rogue Backdoor CEO',
          email: 'rogueceo@emeraldcrest.test',
          password: 'Password123!',
          role: 'ceo',
          branchId: bizABranch1Id,
        },
        bizAManagerCookie
      )
    );
    expect(res.status).toBe(403);

    const db = await getDb();
    const row = await db.prepare(`SELECT id FROM users WHERE LOWER(email) = 'rogueceo@emeraldcrest.test'`).get();
    expect(row).toBeUndefined();
  });

  it('2. Manager attempting to grant BUSINESS_SETTINGS_MANAGE, arbitrary permissions, or invalid roles is rejected', async () => {
    const resSettingsPerm = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Perm Escalated Staff',
          email: 'perm-escalated@emeraldcrest.test',
          password: 'Password123!',
          role: 'waiter',
          branchId: bizABranch1Id,
          permissions: [PERMISSIONS.POS_ORDERS_VIEW, PERMISSIONS.BUSINESS_SETTINGS_MANAGE],
        },
        bizAManagerCookie
      )
    );
    expect(resSettingsPerm.status).toBe(403);

    const resUnknownPerm = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Fake Perm Staff',
          email: 'fakeperm@emeraldcrest.test',
          password: 'Password123!',
          role: 'waiter',
          branchId: bizABranch1Id,
          permissions: ['super_admin.override'],
        },
        bizAManagerCookie
      )
    );
    expect(resUnknownPerm.status).toBe(400);

    const resSuperAdminRole = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Platform Role Attempt',
          email: 'superrole@emeraldcrest.test',
          password: 'Password123!',
          role: 'super_admin',
          branchId: bizABranch1Id,
        },
        bizACeoCookie
      )
    );
    expect(resSuperAdminRole.status).toBe(403);

    const resUnknownRole = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Unknown Role Attempt',
          email: 'unknownrole@emeraldcrest.test',
          password: 'Password123!',
          role: 'overlord',
          branchId: bizACeoCookie ? bizABranch1Id : '',
        },
        bizACeoCookie
      )
    );
    expect(resUnknownRole.status).toBe(400);
  });

  it('3. Branch manager cannot promote another user or modify CEO/manager/accountant privilege accounts', async () => {
    // Promote Branch 1 waiter -> ceo
    const promoteToCeo = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bizABranch1WaiterEmpId, role: 'ceo' },
        bizABranch1MgrCookie
      )
    );
    expect(promoteToCeo.status).toBe(403);

    // Promote Branch 1 waiter -> manager
    const promoteToManager = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bizABranch1WaiterEmpId, role: 'manager' },
        bizABranch1MgrCookie
      )
    );
    expect(promoteToManager.status).toBe(403);

    // Grant ACCOUNTING_MANAGE (which branch_manager does not hold) via permissions array
    const grantAccounting = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        {
          id: bizABranch1WaiterEmpId,
          permissions: [PERMISSIONS.POS_ORDERS_VIEW, PERMISSIONS.ACCOUNTING_MANAGE],
        },
        bizABranch1MgrCookie
      )
    );
    expect(grantAccounting.status).toBe(403);

    // Branch manager trying to suspend CEO or General Manager
    const suspendCeo = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bizACeoEmpId, status: 'suspended' },
        bizABranch1MgrCookie
      )
    );
    expect(suspendCeo.status).toBe(403);

    const suspendGm = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bizAManagerEmpId, status: 'suspended' },
        bizABranch1MgrCookie
      )
    );
    expect(suspendGm.status).toBe(403);
  });

  it('4. Branch manager cannot view, create, or edit employees in another branch (403)', async () => {
    const getOtherBranch = await managerEmpGet(
      makeJsonReq(`http://localhost/api/manager/employees?branchId=${bizABranch2Id}`, 'GET', undefined, bizABranch1MgrCookie)
    );
    expect(getOtherBranch.status).toBe(403);

    const createOtherBranch = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Unauthorized Branch 2 Staff',
          email: 'unauth-b2@emeraldcrest.test',
          password: 'Password123!',
          role: 'waiter',
          branchId: bizABranch2Id,
        },
        bizABranch1MgrCookie
      )
    );
    expect(createOtherBranch.status).toBe(403);

    const editOtherBranchEmp = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bizABranch2WaiterEmpId, role: 'cashier' },
        bizABranch1MgrCookie
      )
    );
    expect(editOtherBranchEmp.status).toBe(403);

    // Also block transferring a Branch 1 waiter into Branch 2
    const transferOut = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bizABranch1WaiterEmpId, branchId: bizABranch2Id },
        bizABranch1MgrCookie
      )
    );
    expect(transferOut.status).toBe(403);
  });

  it('5. Self-modification of role, permissions, branch, or status via PATCH fails with 403', async () => {
    const bmSelfPromote = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bizABranch1MgrEmpId, role: 'ceo' },
        bizABranch1MgrCookie
      )
    );
    expect(bmSelfPromote.status).toBe(403);

    const mgrSelfPerm = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        {
          id: bizAManagerEmpId,
          permissions: [PERMISSIONS.STAFF_MANAGE, PERMISSIONS.BUSINESS_SETTINGS_MANAGE],
        },
        bizAManagerCookie
      )
    );
    expect(mgrSelfPerm.status).toBe(403);

    const ceoSelfSuspend = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bizACeoEmpId, status: 'suspended' },
        bizACeoCookie
      )
    );
    expect(ceoSelfSuspend.status).toBe(403);
  });

  it('6. Managing an employee or branch belonging to another business is rejected (403) and logged', async () => {
    const crossTenantPatch = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bizBWaiterEmpId, status: 'suspended' },
        bizACeoCookie
      )
    );
    expect(crossTenantPatch.status).toBe(403);

    const crossTenantBranchPost = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Cross Tenant Staff',
          email: 'cross-tenant@emeraldcrest.test',
          password: 'Password123!',
          role: 'waiter',
          branchId: bizBBranchId,
        },
        bizACeoCookie
      )
    );
    expect(crossTenantBranchPost.status).toBe(403);

    const db = await getDb();
    const alerts = (await db
      .prepare(
        `SELECT alert_type, risk_level FROM loss_prevention_alerts
         WHERE business_id = ? AND alert_type = 'cross_tenant_attempt'`
      )
      .all(bizAId)) as Array<{ alert_type: string; risk_level: string }>;
    expect(alerts.length).toBeGreaterThanOrEqual(2);
    expect(alerts[0].risk_level).toBe('critical');
  });

  it('7. Valid CEO can create/update managers and staff across branches cleanly', async () => {
    const res = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Branch 2 Supervisor',
          email: 'sup2@emeraldcrest.test',
          password: 'Password123!',
          role: 'supervisor',
          branchId: bizABranch2Id,
        },
        bizACeoCookie
      )
    );
    expect(res.status).toBe(201);
    const created = await res.json();

    const patchRes = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        {
          id: created.id,
          role: 'branch_manager',
          permissions: [
            PERMISSIONS.STAFF_MANAGE,
            PERMISSIONS.POS_ORDERS_VIEW,
            PERMISSIONS.BUSINESS_SETTINGS_MANAGE,
          ],
        },
        bizACeoCookie
      )
    );
    expect(patchRes.status).toBe(200);
  });

  it('8. Valid manager and branch manager can perform permitted staff operations within scope', async () => {
    // Manager creates a receptionist in Branch 2 cleanly
    const gmCreate = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Branch 2 Receptionist',
          email: 'recep2@emeraldcrest.test',
          password: 'Password123!',
          role: 'receptionist',
          branchId: bizABranch2Id,
        },
        bizAManagerCookie
      )
    );
    expect(gmCreate.status).toBe(201);

    // Branch 1 manager creates a cashier in Branch 1 and updates Waiter 1 to cashier
    const bmCreate = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Branch 1 Cashier',
          email: 'cashier1@emeraldcrest.test',
          password: 'Password123!',
          role: 'cashier',
          branchId: bizABranch1Id,
          departmentId: bizADept1Id,
        },
        bizABranch1MgrCookie
      )
    );
    expect(bmCreate.status).toBe(201);

    const bmList = await managerEmpGet(
      makeJsonReq('http://localhost/api/manager/employees', 'GET', undefined, bizABranch1MgrCookie)
    );
    expect(bmList.status).toBe(200);
    const listJson = await bmList.json();
    expect(listJson.employees.every((e: { branch_id: string }) => e.branch_id === bizABranch1Id)).toBe(true);
  });

  it('9. Downgrading role or revoking permissions immediately revokes the target user existing sessions', async () => {
    // Create a temporary branch manager and log them in
    const createTarget = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Demote Target Manager',
          email: 'demote-target@emeraldcrest.test',
          password: 'Password123!',
          role: 'branch_manager',
          branchId: bizABranch1Id,
        },
        bizACeoCookie
      )
    );
    expect(createTarget.status).toBe(201);
    const targetJson = await createTarget.json();

    const targetLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'demote-target@emeraldcrest.test',
        password: 'Password123!',
      })
    );
    const targetChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        targetLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    const targetCookie = targetChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(targetCookie).toBeTruthy();

    // Verify token works before demotion
    const preCheck = await managerEmpGet(
      makeJsonReq('http://localhost/api/manager/employees', 'GET', undefined, targetCookie)
    );
    expect(preCheck.status).toBe(200);

    // CEO downgrades employee from branch_manager -> waiter (also should reset permissions & revoke sessions)
    const demoteRes = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: targetJson.id, role: 'waiter' },
        bizACeoCookie
      )
    );
    expect(demoteRes.status).toBe(200);

    // Verify active sessions were revoked in DB
    const db = await getDb();
    const activeSessions = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ? AND revoked_at IS NULL`)
      .get(targetJson.userId)) as { cnt: number };
    expect(Number(activeSessions.cnt)).toBe(0);

    // Old session cookie must immediately fail with 401
    const postCheck = await managerEmpGet(
      makeJsonReq('http://localhost/api/manager/employees', 'GET', undefined, targetCookie)
    );
    expect(postCheck.status).toBe(401);

    // Also verify permissions were cleanly reset to waiter defaults (not stale branch_manager permissions)
    const updatedEmp = (await db
      .prepare(`SELECT role, permissions_json FROM employees WHERE id = ?`)
      .get(targetJson.id)) as { role: string; permissions_json: string };
    expect(updatedEmp.role).toBe('waiter');
    expect(JSON.parse(updatedEmp.permissions_json)).not.toContain(PERMISSIONS.STAFF_MANAGE);

    // Even Waiter 1 remains usable — verify a simple permission revocation also revokes sessions
    const w1Login = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'waiter1@emeraldcrest.test',
        password: 'Password123!',
      })
    );
    const w1Chg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        w1Login.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    const w1Cookie = w1Chg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(w1Cookie).toBeTruthy();

    const permRevokeRes = await managerEmpPatch(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bizABranch1WaiterEmpId, permissions: [PERMISSIONS.POS_ORDERS_VIEW] },
        bizABranch1MgrCookie
      )
    );
    expect(permRevokeRes.status).toBe(200);

    const w1Active = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ? AND revoked_at IS NULL`)
      .get(bizABranch1WaiterUserId)) as { cnt: number };
    expect(Number(w1Active.cnt)).toBe(0);

    const w1PostCheck = await authMeGet(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, w1Cookie));
    expect(w1PostCheck.status).toBe(200);
    expect((await w1PostCheck.json()).user).toBeNull();

    const w1WorkspaceCheck = await staffWorkspaceGet(
      makeJsonReq('http://localhost/api/staff/workspace', 'GET', undefined, w1Cookie)
    );
    expect(w1WorkspaceCheck.status).toBe(401);
  });

  it('10. Mismatched portalType/role DB records & spoofed request payload fields cannot impersonate CEO or cross tenants', async () => {
    expect(
      hasPermission(
        {
          sessionId: 'sess_fake',
          userId: 'usr_fake',
          email: 'fake@emeraldcrest.test',
          fullName: 'Corrupt Staff',
          portalType: 'staff',
          platformRole: null,
          businessId: bizAId,
          branchId: bizABranch1Id,
          departmentId: null,
          departmentType: null,
          departmentName: null,
          employeeId: 'emp_fake',
          role: 'ceo',
          permissions: [],
          customerId: null,
          riderId: null,
          riderType: null,
        },
        PERMISSIONS.BUSINESS_SETTINGS_MANAGE
      )
    ).toBe(false);

    // End-to-end DB + login check: portal_type='staff' with role='ceo' cannot access management or CEO settings
    const db = await getDb();
    const corruptUserId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, is_active)
         VALUES (?, 'corrupt-role-ceo@emeraldcrest.test', '+2348000009991', ?, 'Corrupt Role CEO', 'staff', 1, 1)`
      )
      .run(corruptUserId, hashPassword('Password123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, role, employee_code, permissions_json, status)
         VALUES (?, ?, ?, ?, 'ceo', 'EMP-9991', '[]', 'active')`
      )
      .run(newId('emp'), corruptUserId, bizAId, bizABranch1Id);

    const corruptLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'corrupt-role-ceo@emeraldcrest.test',
        password: 'Password123!',
      })
    );
    const corruptCookie = corruptLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(corruptCookie).toBeTruthy();

    const corruptEmpGet = await managerEmpGet(
      makeJsonReq('http://localhost/api/manager/employees', 'GET', undefined, corruptCookie)
    );
    expect(corruptEmpGet.status).toBe(403);

    const corruptSettings = await managerSettingsPatch(
      makeJsonReq('http://localhost/api/manager/settings', 'PATCH', { primaryColor: '#112233' }, corruptCookie)
    );
    expect(corruptSettings.status).toBe(403);

    // Mismatched portal_type='ceo' with role='waiter' cannot access management endpoints either
    const mismatchUserId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, is_active)
         VALUES (?, 'mismatch-portal-ceo@emeraldcrest.test', '+2348000009992', ?, 'Mismatch Portal CEO', 'ceo', 1, 1)`
      )
      .run(mismatchUserId, hashPassword('Password123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, role, employee_code, permissions_json, status)
         VALUES (?, ?, ?, ?, 'waiter', 'EMP-9992', '[]', 'active')`
      )
      .run(newId('emp'), mismatchUserId, bizAId, bizABranch1Id);

    const mismatchLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'mismatch-portal-ceo@emeraldcrest.test',
        password: 'Password123!',
      })
    );
    const mismatchCookie = mismatchLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(mismatchCookie).toBeTruthy();

    const mismatchEmpGet = await managerEmpGet(
      makeJsonReq('http://localhost/api/manager/employees', 'GET', undefined, mismatchCookie)
    );
    expect(mismatchEmpGet.status).toBe(403);

    // Payload tampering: manager passes portalType='ceo' & foreign businessId while creating waiter -> server ignores spoofed portalType/businessId
    const spoofedPayloadRes = await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Spoofed Waiter',
          email: 'spoofed-waiter@emeraldcrest.test',
          password: 'Password123!',
          role: 'waiter',
          portalType: 'ceo',
          businessId: bizBId,
          branchId: bizABranch1Id,
        },
        bizAManagerCookie
      )
    );
    expect(spoofedPayloadRes.status).toBe(201);
    const spoofedJson = await spoofedPayloadRes.json();
    const createdUser = (await db
      .prepare(`SELECT portal_type FROM users WHERE id = ?`)
      .get(spoofedJson.userId)) as { portal_type: string };
    const createdEmp = (await db
      .prepare(`SELECT business_id, role FROM employees WHERE id = ?`)
      .get(spoofedJson.id)) as { business_id: string; role: string };
    expect(createdUser.portal_type).toBe('staff');
    expect(createdEmp.business_id).toBe(bizAId);
    expect(createdEmp.role).toBe('waiter');

    // Manager also cannot access CEO-only settings route
    const mgrSettings = await managerSettingsPatch(
      makeJsonReq(
        'http://localhost/api/manager/settings',
        'PATCH',
        { primaryColor: '#112233' },
        bizAManagerCookie
      )
    );
    expect(mgrSettings.status).toBe(403);
  });
});
