import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase-c-workforce-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'test_auth_secret_phase_c_workforce_987654321';

import { PERMISSIONS } from '@/lib/auth/permissions';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';
import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { setWorkforceTestObserver } from '@/lib/domain/workforce';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { GET as authMeRoute } from '@/app/api/auth/me/route';
import { POST as registerCustomerRoute } from '@/app/api/auth/register/route';
import { GET as acceptInviteGetRoute, POST as acceptInvitePostRoute } from '@/app/api/auth/accept-invite/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { GET as ceoOverviewRoute } from '@/app/api/ceo/overview/route';
import { GET as ceoAuditLogsRoute } from '@/app/api/ceo/audit-logs/route';
import {
  GET as ceoOwnershipTransferGetRoute,
  POST as ceoOwnershipTransferPostRoute,
} from '@/app/api/ceo/ownership-transfer/route';
import { POST as createBranchRoute } from '@/app/api/manager/branches/route';
import { POST as createDeptRoute } from '@/app/api/manager/departments/route';
import {
  GET as managerEmpGetRoute,
  POST as managerEmpPostRoute,
  PATCH as managerEmpPatchRoute,
} from '@/app/api/manager/employees/route';
import {
  GET as managerInviteGetRoute,
  POST as managerInvitePostRoute,
  PATCH as managerInvitePatchRoute,
  DELETE as managerInviteDeleteRoute,
} from '@/app/api/manager/employees/invitations/route';
import { GET as managerOverviewRoute } from '@/app/api/manager/overview/route';
import { GET as managerLossPrevGetRoute } from '@/app/api/manager/loss-prevention/route';
import { GET as managerSettingsGetRoute, PATCH as managerSettingsPatchRoute } from '@/app/api/manager/settings/route';
import { GET as managerReportsGetRoute } from '@/app/api/manager/reports/route';
import { GET as managerReportsExportRoute } from '@/app/api/manager/reports/export/route';
import { GET as managerApprovalsGetRoute } from '@/app/api/manager/approvals/route';
import { GET as managerCashiersGetRoute } from '@/app/api/manager/cashiers/route';
import { GET as managerDeliveryOverviewRoute } from '@/app/api/manager/delivery/overview/route';
import { PATCH as managerHrPatchRoute } from '@/app/api/manager/hr/route';
import { GET as staffWorkspaceRoute } from '@/app/api/staff/workspace/route';
import {
  GET as staffSecurityGetRoute,
  POST as staffSecurityPostRoute,
  PATCH as staffSecurityPatchRoute,
} from '@/app/api/staff/security/route';
import { WorkforceManagementPanel } from '@/components/workforce/WorkforceManagementPanel';
import { OwnershipTransferPanel } from '@/components/ceo/OwnershipTransferPanel';
import { AuditLogsPanel } from '@/components/ceo/AuditLogsPanel';
import { SecurityOperationsPanel } from '@/components/staff/SecurityOperationsPanel';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const activatedTestPasswords = new Map<string, string>();

async function loginAs(email: string, password: string, portal?: 'customer' | 'staff' | 'ceo') {
  const actualPw = activatedTestPasswords.get(email.trim().toLowerCase()) || password;
  const res = await loginRoute(
    makeJsonReq('http://localhost/api/auth/login', 'POST', {
      email,
      password: actualPw,
      ...(portal ? { portal } : {}),
    })
  );
  let cookie = res.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  const body = await res.json();
  if (res.status === 200 && body.requiresPasswordChange && cookie) {
    const nextPw = `${password}#Active`;
    const chg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: actualPw, newPassword: nextPw, confirmPassword: nextPw },
        cookie
      )
    );
    if (chg.status === 200) {
      cookie = chg.cookies.get(SESSION_COOKIE_NAME)?.value || cookie;
      activatedTestPasswords.set(email.trim().toLowerCase(), nextPw);
    }
  }
  return { status: res.status, cookie, body };
}

describe('Phase C: Enterprise CEO, Manager Authority, Individual Workforce & Subscription Seat Governance', () => {
  let superAdminCookie = '';

  // Primary test tenant on Enterprise initially, plus quota-specific Essential tenant
  let bizId = '';
  let ceoUserId = '';
  let ceoEmpId = '';
  let ceoCookie = '';
  let branchAId = '';
  let branchBId = '';
  let deptReceptionAId = '';
  let deptReceptionBId = '';

  // Second isolated tenant
  let otherBizId = '';
  let otherBranchId = '';
  let otherWaiterEmpId = '';

  // Essential seat-cap tenant
  let capBizId = '';
  let capCeoCookie = '';
  let capCeoEmpId = '';
  let capBranchId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const sa = await loginPlatformAdminWithMfaInTest('superadmin@gnvworldwide.com', 'GnvSuperAdmin2027!');
    expect(sa.status).toBe(200);
    superAdminCookie = sa.cookie;

    // 1. Register primary Enterprise business (Aurora Grand Hospitality)
    const regMain = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Aurora Grand Hospitality',
        category: 'Hotels & Resorts',
        businessEmail: 'hq@auroragrand.test',
        phone: '+2348010002001',
        address: '1 Admiralty Way, Lekki Phase 1',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Chief Folake Adeyemi',
        ownerEmail: 'ceo@auroragrand.test',
        ownerPassword: 'CeoPassword2027!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regMain.status).toBe(201);
    const mainJson = await regMain.json();
    bizId = mainJson.business.id;
    branchAId = mainJson.business.primaryBranchId;

    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@auroragrand.test'`).run();
    const activateMain = await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizId}`,
        'PATCH',
        { action: 'activate', planCode: 'enterprise', extendDays: 365, reason: 'Phase C main test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizId }) }
    );
    expect(activateMain.status).toBe(200);

    const mainBizRow = (await db
      .prepare(`SELECT owner_user_id FROM businesses WHERE id = ?`)
      .get(bizId)) as { owner_user_id: string };
    ceoUserId = mainBizRow.owner_user_id;
    const mainCeoEmp = (await db
      .prepare(`SELECT id FROM employees WHERE business_id = ? AND user_id = ?`)
      .get(bizId, ceoUserId)) as { id: string };
    ceoEmpId = mainCeoEmp.id;

    const ceoLogin = await loginAs('ceo@auroragrand.test', 'CeoPassword2027!', 'ceo');
    expect(ceoLogin.status).toBe(200);
    ceoCookie = ceoLogin.cookie;

    // Create Branch B and reception departments in both branches
    const brBRes = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        {
          name: 'Aurora Abuja Annex',
          code: 'ABJ',
          city: 'Abuja',
          state: 'FCT',
          address: '45 Maitama Crescent',
        },
        ceoCookie
      )
    );
    expect(brBRes.status).toBe(201);
    branchBId = (await brBRes.json()).id;

    const dARes = await createDeptRoute(
      makeJsonReq(
        'http://localhost/api/manager/departments',
        'POST',
        { branchId: branchAId, name: 'Front Desk Lekki', type: 'reception' },
        ceoCookie
      )
    );
    expect(dARes.status).toBe(201);
    deptReceptionAId = (await dARes.json()).id;

    const dBRes = await createDeptRoute(
      makeJsonReq(
        'http://localhost/api/manager/departments',
        'POST',
        { branchId: branchBId, name: 'Front Desk Abuja', type: 'reception' },
        ceoCookie
      )
    );
    expect(dBRes.status).toBe(201);
    deptReceptionBId = (await dBRes.json()).id;

    // 2. Register second isolated business (to verify strict cross-tenant boundaries)
    const regOther = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Sapphire Suites',
        category: 'Hotels',
        businessEmail: 'hq@sapphire.test',
        phone: '+2348020003001',
        address: '8 GRA',
        city: 'Port Harcourt',
        state: 'Rivers',
        country: 'Nigeria',
        ownerName: 'Chief Chinedu Eze',
        ownerEmail: 'ceo@sapphire.test',
        ownerPassword: 'OtherPassword2027!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regOther.status).toBe(201);
    const otherJson = await regOther.json();
    otherBizId = otherJson.business.id;
    otherBranchId = otherJson.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@sapphire.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${otherBizId}`,
        'PATCH',
        { action: 'activate', planCode: 'essential', extendDays: 365, reason: 'Other tenant' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: otherBizId }) }
    );
    const otherCeoLogin = await loginAs('ceo@sapphire.test', 'OtherPassword2027!');
    const owRes = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Sapphire Waiter',
          email: 'waiter@sapphire.test',
          password: 'Password123!',
          role: 'waiter',
          branchId: otherBranchId,
        },
        otherCeoLogin.cookie
      )
    );
    expect(owRes.status).toBe(201);
    otherWaiterEmpId = (await owRes.json()).id;

    // 3. Register Essential seat-limit business (max 3 staff excluding CEO)
    const regCap = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Olive Bistro Limited',
        category: 'Restaurants',
        businessEmail: 'hq@olivebistro.test',
        phone: '+2348030004001',
        address: '12 Allen Avenue',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Adaeze Nwosu',
        ownerEmail: 'ceo@olivebistro.test',
        ownerPassword: 'CapCeoPassword2027!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'essential',
      })
    );
    expect(regCap.status).toBe(201);
    const capJson = await regCap.json();
    capBizId = capJson.business.id;
    capBranchId = capJson.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@olivebistro.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${capBizId}`,
        'PATCH',
        { action: 'activate', planCode: 'essential', extendDays: 365, reason: 'Essential seat-cap test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: capBizId }) }
    );
    const capCeoRow = (await db
      .prepare(`SELECT id FROM employees WHERE business_id = ? AND role = 'ceo'`)
      .get(capBizId)) as { id: string };
    capCeoEmpId = capCeoRow.id;
    capCeoCookie = (await loginAs('ceo@olivebistro.test', 'CapCeoPassword2027!', 'ceo')).cookie;
    expect(capCeoCookie).toBeTruthy();
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore cleanup failures
    }
  });

  it('1. Enforces CEO vs Manager portal separation, portal_type/role rules, and logs non-CEO escalation attempts', async () => {
    const db = await getDb();

    // Create General Manager, Branch Manager A, Delivery Manager A, and Customer
    const gmRes = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Kunle General Manager',
          email: 'gm@auroragrand.test',
          password: 'Password123!',
          role: 'manager',
          branchId: branchAId,
        },
        ceoCookie
      )
    );
    expect(gmRes.status).toBe(201);

    const bmARes = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Tunde Branch Manager',
          email: 'bma@auroragrand.test',
          password: 'Password123!',
          role: 'branch_manager',
          branchId: branchAId,
        },
        ceoCookie
      )
    );
    expect(bmARes.status).toBe(201);

    const delMgrRes = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ibrahim Delivery Manager',
          email: 'delmgr@auroragrand.test',
          password: 'Password123!',
          role: 'delivery_manager',
          branchId: branchAId,
        },
        ceoCookie
      )
    );
    expect(delMgrRes.status).toBe(201);

    const custReg = await registerCustomerRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Guest Obi',
        email: 'guest.obi@auroragrand.test',
        phone: '+2348099988877',
        password: 'Password123!',
      })
    );
    expect(custReg.status).toBe(201);

    // Login with portal: 'ceo' rejects non-CEO General Manager & Customer
    const gmCeoLogin = await loginAs('gm@auroragrand.test', 'Password123!', 'ceo');
    expect(gmCeoLogin.status).toBe(403);
    const custCeoLogin = await loginAs('guest.obi@auroragrand.test', 'Password123!', 'ceo');
    expect(custCeoLogin.status).toBe(403);

    // Standard logins
    const gmLogin = await loginAs('gm@auroragrand.test', 'Password123!');
    expect(gmLogin.status).toBe(200);
    const bmaLogin = await loginAs('bma@auroragrand.test', 'Password123!');
    expect(bmaLogin.status).toBe(200);
    const delLogin = await loginAs('delmgr@auroragrand.test', 'Password123!');
    expect(delLogin.status).toBe(200);

    // Verify canonical portal path resolution helper
    expect(resolveAuthorizedPortalPath({ portalType: 'ceo', role: 'ceo' })).toBe('/ceo');
    expect(resolveAuthorizedPortalPath({ portalType: 'staff', role: 'manager' })).toBe('/manager');
    expect(resolveAuthorizedPortalPath({ portalType: 'staff', role: 'branch_manager' })).toBe('/manager');
    expect(resolveAuthorizedPortalPath({ portalType: 'staff', role: 'accountant' })).toBe('/accountant');
    expect(resolveAuthorizedPortalPath({ portalType: 'staff', role: 'security' })).toBe('/staff');
    expect(resolveAuthorizedPortalPath({ portalType: 'staff', role: 'rider', riderId: 'rdr_1' })).toBe('/rider');
    expect(resolveAuthorizedPortalPath({ portalType: 'customer' })).toBe('/customer');
    expect(resolveAuthorizedPortalPath({ portalType: 'platform_admin' })).toBe('/super-admin');

    // CEO accesses /api/ceo/overview & /api/ceo/audit-logs cleanly
    const ceoOvRes = await ceoOverviewRoute(
      makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, ceoCookie)
    );
    expect(ceoOvRes.status).toBe(200);
    const ceoOv = await ceoOvRes.json();
    expect(ceoOv.business.owner_user_id).toBe(ceoUserId);
    expect(ceoOv.workforceSummary.usedStaffSeats).toBeGreaterThanOrEqual(3);

    // PHC-AUD-02: Missing/NULL businesses.owner_user_id must fail closed on requireCeoSession
    await db.prepare(`UPDATE businesses SET owner_user_id = NULL WHERE id = ?`).run(bizId);
    const nullOwnerCeoOv = await ceoOverviewRoute(
      makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, ceoCookie)
    );
    expect(nullOwnerCeoOv.status).toBe(403);
    expect((await nullOwnerCeoOv.json()).code).toBe('FORBIDDEN_CEO_ONLY');
    await db.prepare(`UPDATE businesses SET owner_user_id = ? WHERE id = ?`).run(ceoUserId, bizId);

    const ceoAuditRes = await ceoAuditLogsRoute(
      makeJsonReq('http://localhost/api/ceo/audit-logs?page=1&limit=10', 'GET', undefined, ceoCookie)
    );
    expect(ceoAuditRes.status).toBe(200);

    // Non-CEO callers are rejected with 403 and generate loss_prevention_alerts entries
    const beforeAlerts = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'role_escalation_attempt'`)
      .get(bizId)) as { cnt: number };

    for (const cookie of [gmLogin.cookie, bmaLogin.cookie, delLogin.cookie]) {
      const r1 = await ceoOverviewRoute(makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, cookie));
      expect(r1.status).toBe(403);
      const r2 = await ceoAuditLogsRoute(makeJsonReq('http://localhost/api/ceo/audit-logs', 'GET', undefined, cookie));
      expect(r2.status).toBe(403);
      const r3 = await ceoOwnershipTransferGetRoute(
        makeJsonReq('http://localhost/api/ceo/ownership-transfer', 'GET', undefined, cookie)
      );
      expect(r3.status).toBe(403);
    }

    const afterAlerts = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'role_escalation_attempt'`)
      .get(bizId)) as { cnt: number };
    expect(afterAlerts.cnt).toBeGreaterThanOrEqual(beforeAlerts.cnt + 9);
  });

  it('2. Enforces permission checks across secondary manager APIs and live permissionOverrides grants/revokes', async () => {
    const db = await getDb();

    // Branch manager default does NOT have BUSINESS_SETTINGS_MANAGE or LOSS_PREVENTION_MANAGE
    const bmaCookie = (await loginAs('bma@auroragrand.test', 'Password123!')).cookie;
    const delCookie = (await loginAs('delmgr@auroragrand.test', 'Password123!')).cookie;

    // Delivery Manager does NOT have LOSS_PREVENTION_MANAGE -> 403
    const lpDenied = await managerLossPrevGetRoute(
      makeJsonReq('http://localhost/api/manager/loss-prevention', 'GET', undefined, delCookie)
    );
    expect(lpDenied.status).toBe(403);

    // Without BUSINESS_SETTINGS_MANAGE -> settings GET/PATCH -> 403
    const settingsGetDenied = await managerSettingsGetRoute(
      makeJsonReq('http://localhost/api/manager/settings', 'GET', undefined, bmaCookie)
    );
    expect(settingsGetDenied.status).toBe(403);
    const settingsPatchDenied = await managerSettingsPatchRoute(
      makeJsonReq('http://localhost/api/manager/settings', 'PATCH', { brandPrimaryColor: '#000000' }, bmaCookie)
    );
    expect(settingsPatchDenied.status).toBe(403);

    // Delivery Manager lacks STAFF_MANAGE/REPORTS_EXECUTIVE/ACCOUNTING_VIEW/LOSS_PREVENTION/CASHIER/APPROVALS
    // PHC-AUD-03: GET /api/manager/employees enforces STAFF_MANAGE (blocks delivery_manager and managers with STAFF_MANAGE revoked)
    expect(
      (await managerEmpGetRoute(makeJsonReq('http://localhost/api/manager/employees', 'GET', undefined, delCookie))).status
    ).toBe(403);
    expect(
      (await managerReportsGetRoute(makeJsonReq('http://localhost/api/manager/reports', 'GET', undefined, delCookie))).status
    ).toBe(200);
    expect(
      (await managerReportsExportRoute(makeJsonReq('http://localhost/api/manager/reports/export', 'GET', undefined, delCookie))).status
    ).toBe(403);
    expect(
      (await managerApprovalsGetRoute(makeJsonReq('http://localhost/api/manager/approvals', 'GET', undefined, delCookie))).status
    ).toBe(403);
    expect(
      (await managerCashiersGetRoute(makeJsonReq('http://localhost/api/manager/cashiers', 'GET', undefined, delCookie))).status
    ).toBe(403);

    // Delivery Manager CAN read their scoped /api/manager/delivery/overview (no false global block on GET)
    const delOv = await managerDeliveryOverviewRoute(
      makeJsonReq('http://localhost/api/manager/delivery/overview', 'GET', undefined, delCookie)
    );
    expect(delOv.status).toBe(200);

    // Manager overview omits executive financials/alerts for delivery_manager lacking REPORTS_EXECUTIVE/LOSS_PREVENTION_MANAGE
    const delMgrOv = await managerOverviewRoute(
      makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, delCookie)
    );
    expect(delMgrOv.status).toBe(200);
    const delMgrJson = await delMgrOv.json();
    expect(delMgrJson.metrics).toBeNull();
    expect(delMgrJson.openAlerts).toEqual([]);

    // Permission overrides: CEO grants LOSS_PREVENTION_MANAGE to Branch Manager A and revokes BRANCHES_MANAGE
    const bmaEmpRow = (await db
      .prepare(`SELECT id FROM employees WHERE business_id = ? AND role = 'branch_manager'`)
      .get(bizId)) as { id: string };

    const grantRes = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        {
          id: bmaEmpRow.id,
          permissionOverrides: {
            grants: [PERMISSIONS.STAFF_MANAGE],
            revokes: [PERMISSIONS.LOSS_PREVENTION_MANAGE, PERMISSIONS.BRANCHES_MANAGE],
          },
          reason: 'Revoke LP review & branch edit right via override',
        },
        ceoCookie
      )
    );
    expect(grantRes.status).toBe(200);

    // Prior session for bma@auroragrand.test was automatically invalidated
    const oldMe = await authMeRoute(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, bmaCookie));
    expect(oldMe.status).toBe(200);
    expect((await oldMe.json()).user).toBeNull();
    const oldOverview = await managerOverviewRoute(
      makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, bmaCookie)
    );
    expect(oldOverview.status).toBe(401);

    // New login reflects overrides immediately (revoked LOSS_PREVENTION_MANAGE is blocked at route & session)
    const bmaFresh = await loginAs('bma@auroragrand.test', 'Password123!');
    expect(bmaFresh.status).toBe(200);
    const bmaFreshMe = await (await authMeRoute(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, bmaFresh.cookie))).json();
    expect(bmaFreshMe.user.permissions).not.toContain(PERMISSIONS.LOSS_PREVENTION_MANAGE);
    expect(bmaFreshMe.user.permissions).not.toContain(PERMISSIONS.BRANCHES_MANAGE);

    const lpRevokedDenied = await managerLossPrevGetRoute(
      makeJsonReq('http://localhost/api/manager/loss-prevention', 'GET', undefined, bmaFresh.cookie)
    );
    expect(lpRevokedDenied.status).toBe(403);

    // CEO grants LOSS_PREVENTION_MANAGE to Delivery Manager via override
    const delEmpRow = (await db
      .prepare(`SELECT id FROM employees WHERE business_id = ? AND role = 'delivery_manager'`)
      .get(bizId)) as { id: string };
    const delGrantRes = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        {
          id: delEmpRow.id,
          permissionOverrides: { grants: [PERMISSIONS.LOSS_PREVENTION_MANAGE], revokes: [] },
          reason: 'Grant LP audit visibility to delivery manager',
        },
        ceoCookie
      )
    );
    expect(delGrantRes.status).toBe(200);
    const delFresh = await loginAs('delmgr@auroragrand.test', 'Password123!');
    const delFreshMe = await (await authMeRoute(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, delFresh.cookie))).json();
    expect(delFreshMe.user.permissions).toContain(PERMISSIONS.LOSS_PREVENTION_MANAGE);
    const lpAllowed = await managerLossPrevGetRoute(
      makeJsonReq('http://localhost/api/manager/loss-prevention', 'GET', undefined, delFresh.cookie)
    );
    expect(lpAllowed.status).toBe(200);

    // Delegated branch manager CANNOT grant BUSINESS_SETTINGS_MANAGE they don't hold
    const escRes = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        {
          id: bmaEmpRow.id,
          permissionOverrides: { grants: [PERMISSIONS.BUSINESS_SETTINGS_MANAGE], revokes: [] },
        },
        bmaFresh.cookie
      )
    );
    expect(escRes.status).toBe(403);

    // PHC-AUD-04: Self-modification block covers permissionOverrides and departmentId explicitly
    const selfOverrideRes = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bmaEmpRow.id, permissionOverrides: { grants: [], revokes: [PERMISSIONS.STAFF_MANAGE] } },
        bmaFresh.cookie
      )
    );
    expect(selfOverrideRes.status).toBe(403);
    expect((await selfOverrideRes.json()).code).toBe('FORBIDDEN_SELF_MODIFICATION');

    const selfDeptRes = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bmaEmpRow.id, departmentId: deptReceptionAId },
        bmaFresh.cookie
      )
    );
    expect(selfDeptRes.status).toBe(403);
    expect((await selfDeptRes.json()).code).toBe('FORBIDDEN_SELF_MODIFICATION');

    // PHC-AUD-03: Manager without a granted override permission (e.g., BRANCHES_MANAGE) cannot edit/suspend a subordinate granted that override by CEO
    const testSubRes = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Supervisor With Override',
          email: 'sup.override@auroragrand.test',
          password: 'Password123!',
          role: 'supervisor',
          branchId: branchAId,
          permissionOverrides: { grants: [PERMISSIONS.BRANCHES_MANAGE], revokes: [] },
        },
        ceoCookie
      )
    );
    expect(testSubRes.status).toBe(201);
    const testSubId = (await testSubRes.json()).id as string;
    const bmaBlockedByTargetOverride = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: testSubId, status: 'suspended', reason: 'Outside caller permission scope' },
        bmaFresh.cookie
      )
    );
    expect(bmaBlockedByTargetOverride.status).toBe(403);
    expect((await bmaBlockedByTargetOverride.json()).code).toBe('FORBIDDEN_PERMISSION_ESCALATION');
  });

  it('3. Supports multiple individual accounts per role, pagination/search, duplicate email 409 rejection, and invites', async () => {
    // Create 3 Receptionists + 2 Cashiers + 2 Accountants + 2 Security Officers + 2 Waiters individually
    const individuals = [
      { fullName: 'Ngozi Receptionist One', email: 'rec1@auroragrand.test', role: 'receptionist', branchId: branchAId, dept: deptReceptionAId },
      { fullName: 'Amina Receptionist Two', email: 'rec2@auroragrand.test', role: 'receptionist', branchId: branchAId, dept: deptReceptionAId },
      { fullName: 'Chidi Receptionist Three', email: 'rec3@auroragrand.test', role: 'receptionist', branchId: branchBId, dept: deptReceptionBId },
      { fullName: 'Seyi Cashier One', email: 'cash1@auroragrand.test', role: 'cashier', branchId: branchAId },
      { fullName: 'Yemi Cashier Two', email: 'cash2@auroragrand.test', role: 'cashier', branchId: branchBId },
      { fullName: 'Bola Accountant One', email: 'acc1@auroragrand.test', role: 'accountant', branchId: branchAId },
      { fullName: 'Femi Accountant Two', email: 'acc2@auroragrand.test', role: 'accountant', branchId: branchBId },
      { fullName: 'Musa Security One', email: 'sec1@auroragrand.test', role: 'security', branchId: branchAId },
      { fullName: 'Dapo Security Two', email: 'sec2@auroragrand.test', role: 'security', branchId: branchBId },
      { fullName: 'Kemi Waiter One', email: 'wait1@auroragrand.test', role: 'waiter', branchId: branchAId },
      { fullName: 'Olu Waiter Two', email: 'wait2@auroragrand.test', role: 'waiter', branchId: branchBId },
    ];

    for (const s of individuals) {
      const res = await managerEmpPostRoute(
        makeJsonReq(
          'http://localhost/api/manager/employees',
          'POST',
          {
            fullName: s.fullName,
            email: s.email,
            password: 'StaffPassword123!',
            role: s.role,
            branchId: s.branchId,
            ...(s.dept ? { departmentId: s.dept } : {}),
          },
          ceoCookie
        )
      );
      expect(res.status).toBe(201);
    }

    // Duplicate email -> 409 Conflict
    const dupRes = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Duplicate Receptionist',
          email: 'rec1@auroragrand.test',
          password: 'StaffPassword123!',
          role: 'receptionist',
          branchId: branchAId,
        },
        ceoCookie
      )
    );
    expect(dupRes.status).toBe(409);

    // Search + role filter + pagination
    const page1 = await managerEmpGetRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees?role=receptionist&page=1&limit=2',
        'GET',
        undefined,
        ceoCookie
      )
    );
    expect(page1.status).toBe(200);
    const p1Json = await page1.json();
    expect(p1Json.employees).toHaveLength(2);
    expect(p1Json.total).toBe(3);
    expect(p1Json.totalPages).toBe(2);

    const searchRec2 = await managerEmpGetRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees?search=Amina',
        'GET',
        undefined,
        ceoCookie
      )
    );
    expect((await searchRec2.json()).employees).toHaveLength(1);

    // Individual logins work independently
    const rec1Login = await loginAs('rec1@auroragrand.test', 'StaffPassword123!');
    const rec2Login = await loginAs('rec2@auroragrand.test', 'StaffPassword123!');
    const acc1Login = await loginAs('acc1@auroragrand.test', 'StaffPassword123!');
    expect(rec1Login.status).toBe(200);
    expect(rec2Login.status).toBe(200);
    expect(acc1Login.status).toBe(200);
    expect(rec1Login.body.user.id).not.toBe(rec2Login.body.user.id);
    expect(acc1Login.body.redirectTo).toBe('/change-password');
    expect(acc1Login.body.authorizedPortal).toBe('/accountant');

    // PHC-AUD-05: Email Invitation Onboarding Flow: send (no raw token leaked in API!) -> resend rotates token -> inspect -> accept -> replay rejected -> revoke another
    const capturedInviteTokens = new Map<string, string>();
    setWorkforceTestObserver({
      onInviteToken: ({ email, rawToken }) => {
        capturedInviteTokens.set(email, rawToken);
      },
    });
    const invCreate = await managerInvitePostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees/invitations',
        'POST',
        {
          fullName: 'Grace Invited Supervisor',
          email: 'grace.invite@auroragrand.test',
          phone: '+2348055566677',
          role: 'supervisor',
          branchId: branchAId,
          departmentId: deptReceptionAId,
          permissionOverrides: { grants: [PERMISSIONS.POS_DISCOUNT_APPLY], revokes: [] },
        },
        ceoCookie
      )
    );
    expect(invCreate.status).toBe(201);
    const invJson = await invCreate.json();
    expect(invJson.inviteToken).toBeUndefined();
    expect(invJson.inviteUrl).toBeUndefined();
    const initialInviteToken = capturedInviteTokens.get('grace.invite@auroragrand.test') || '';
    expect(initialInviteToken).toBeTruthy();

    // Resend rotates invitation token cleanly and invalidates prior link without exposing raw token in HTTP JSON
    const resendRes = await managerInvitePatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees/invitations',
        'PATCH',
        { id: invJson.id },
        ceoCookie
      )
    );
    expect(resendRes.status).toBe(200);
    const resendJson = await resendRes.json();
    expect(resendJson.inviteToken).toBeUndefined();
    expect(resendJson.inviteUrl).toBeUndefined();
    const graceInviteToken = capturedInviteTokens.get('grace.invite@auroragrand.test') || '';
    expect(graceInviteToken).toBeTruthy();
    expect(graceInviteToken).not.toBe(initialInviteToken);

    const staleAccept = await acceptInvitePostRoute(
      makeJsonReq('http://localhost/api/auth/accept-invite', 'POST', {
        token: initialInviteToken,
        password: 'InviteAcceptedPassword123!',
      })
    );
    expect(staleAccept.status).toBe(404);

    // Duplicate pending invitation blocked (409)
    const dupInv = await managerInvitePostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees/invitations',
        'POST',
        {
          fullName: 'Grace Invited Supervisor',
          email: 'grace.invite@auroragrand.test',
          role: 'supervisor',
          branchId: branchAId,
        },
        ceoCookie
      )
    );
    expect(dupInv.status).toBe(409);

    // Public invite inspection
    const invGet = await acceptInviteGetRoute(
      makeJsonReq(`http://localhost/api/auth/accept-invite?token=${graceInviteToken}`, 'GET')
    );
    expect(invGet.status).toBe(200);
    expect((await invGet.json()).invitation.email).toBe('grace.invite@auroragrand.test');

    // Accept invite -> creates active verified staff user + sets session cookie
    const acceptRes = await acceptInvitePostRoute(
      makeJsonReq('http://localhost/api/auth/accept-invite', 'POST', {
        token: graceInviteToken,
        password: 'InviteAcceptedPassword123!',
      })
    );
    expect(acceptRes.status).toBe(200);
    const acceptJson = await acceptRes.json();
    expect(acceptJson.redirectTo).toBe('/staff');
    const invitedCookie = acceptRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(invitedCookie).toBeTruthy();

    // Reusing consumed invite fails
    const reuseRes = await acceptInvitePostRoute(
      makeJsonReq('http://localhost/api/auth/accept-invite', 'POST', {
        token: graceInviteToken,
        password: 'InviteAcceptedPassword123!',
      })
    );
    expect(reuseRes.status).toBe(409);

    // Invitations list & revocation
    const inv2Create = await managerInvitePostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees/invitations',
        'POST',
        {
          fullName: 'Revoked Invitee',
          email: 'revoked.invite@auroragrand.test',
          role: 'cashier',
          branchId: branchAId,
        },
        ceoCookie
      )
    );
    const inv2Json = await inv2Create.json();
    const inv2RawToken = capturedInviteTokens.get('revoked.invite@auroragrand.test') || '';
    setWorkforceTestObserver(null);
    const listInv = await managerInviteGetRoute(
      makeJsonReq('http://localhost/api/manager/employees/invitations', 'GET', undefined, ceoCookie)
    );
    expect(listInv.status).toBe(200);
    const revokeRes = await managerInviteDeleteRoute(
      makeJsonReq(`http://localhost/api/manager/employees/invitations?id=${inv2Json.id}`, 'DELETE', undefined, ceoCookie)
    );
    expect(revokeRes.status).toBe(200);
    const revokedAccept = await acceptInvitePostRoute(
      makeJsonReq('http://localhost/api/auth/accept-invite', 'POST', {
        token: inv2RawToken,
        password: 'Password123!',
      })
    );
    expect(revokedAccept.status).toBe(409);
  });

  it('4. Delivers dedicated Security Officer workspace and enforces strict branch isolation on /api/staff/security', async () => {
    const sec1Login = await loginAs('sec1@auroragrand.test', 'StaffPassword123!');
    expect(sec1Login.status).toBe(200);

    // Security officer with no department_id loads /api/staff/workspace cleanly with securityMode: true
    const wsRes = await staffWorkspaceRoute(
      makeJsonReq('http://localhost/api/staff/workspace', 'GET', undefined, sec1Login.cookie)
    );
    expect(wsRes.status).toBe(200);
    const wsJson = await wsRes.json();
    expect(wsJson.securityMode).toBe(true);
    expect(wsJson.session.role).toBe('security');

    // Operational staff (cashier & receptionist) without assigned department get structured 409 NO_ASSIGNED_DEPARTMENT (never auto-assigned)
    const db = await getDb();
    const cash1Login = await loginAs('cash1@auroragrand.test', 'StaffPassword123!');
    expect(cash1Login.status).toBe(200);
    const cashNoDept = await staffWorkspaceRoute(
      makeJsonReq('http://localhost/api/staff/workspace', 'GET', undefined, cash1Login.cookie)
    );
    expect(cashNoDept.status).toBe(409);
    const cashNoDeptJson = await cashNoDept.json();
    expect(cashNoDeptJson.code).toBe('NO_ASSIGNED_DEPARTMENT');
    expect(cashNoDeptJson.requiresDepartmentAssignment).toBe(true);

    // Receptionist without assigned department also gets 409 NO_ASSIGNED_DEPARTMENT
    const recNoDeptEmp = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Unassigned Receptionist',
          email: 'rec.nodept@auroragrand.test',
          password: 'StaffPassword123!',
          role: 'receptionist',
          branchId: branchAId,
        },
        ceoCookie
      )
    );
    expect(recNoDeptEmp.status).toBe(201);
    const recNoDeptLogin = await loginAs('rec.nodept@auroragrand.test', 'StaffPassword123!');
    const recNoDeptWs = await staffWorkspaceRoute(
      makeJsonReq('http://localhost/api/staff/workspace', 'GET', undefined, recNoDeptLogin.cookie)
    );
    expect(recNoDeptWs.status).toBe(409);
    expect((await recNoDeptWs.json()).code).toBe('NO_ASSIGNED_DEPARTMENT');

    // Cross-branch departmentId attempt by Branch A cashier remains blocked (403)
    const crossDeptWs = await staffWorkspaceRoute(
      makeJsonReq(`http://localhost/api/staff/workspace?departmentId=${deptReceptionBId}`, 'GET', undefined, cash1Login.cookie)
    );
    expect(crossDeptWs.status).toBe(403);

    // Assigning active department unlocks /api/staff/workspace cleanly (200)
    const cashEmpRow = (await db
      .prepare(`SELECT e.id FROM employees e JOIN users u ON u.id = e.user_id WHERE LOWER(u.email) = 'cash1@auroragrand.test'`)
      .get()) as { id: string };
    await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: cashEmpRow.id, departmentId: deptReceptionAId },
        ceoCookie
      )
    );
    const cashWithDept = await staffWorkspaceRoute(
      makeJsonReq('http://localhost/api/staff/workspace', 'GET', undefined, cash1Login.cookie)
    );
    expect(cashWithDept.status).toBe(200);
    expect((await cashWithDept.json()).department.id).toBe(deptReceptionAId);

    // Inactive department returns 409 DEPARTMENT_INACTIVE cleanly
    await db.prepare(`UPDATE departments SET is_active = 0, status = 'inactive' WHERE id = ?`).run(deptReceptionAId);
    const cashInactiveDept = await staffWorkspaceRoute(
      makeJsonReq('http://localhost/api/staff/workspace', 'GET', undefined, cash1Login.cookie)
    );
    expect(cashInactiveDept.status).toBe(409);
    expect((await cashInactiveDept.json()).code).toBe('DEPARTMENT_INACTIVE');
    await db.prepare(`UPDATE departments SET is_active = 1, status = 'active' WHERE id = ?`).run(deptReceptionAId);

    // /staff UI renders No Department Assigned error card + Sign Out cleanly on 403/404/409
    const staffPageSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/staff/page.tsx'), 'utf8');
    expect(staffPageSrc).toContain('No Department Assigned');
    expect(staffPageSrc).toContain('handleSignOut');
    expect(staffPageSrc).toContain('Sign Out');

    // Record security gate/incident entry in assigned branch A
    const logPost = await staffSecurityPostRoute(
      makeJsonReq(
        'http://localhost/api/staff/security',
        'POST',
        {
          branchId: branchAId,
          logType: 'incident',
          severity: 'high',
          subjectName: 'Unregistered vehicle at gate',
          referenceCode: 'PLATE-LAG-901',
          notes: 'Escorted off premises at 22:15',
        },
        sec1Login.cookie
      )
    );
    expect(logPost.status).toBe(201);
    const logId = (await logPost.json()).id;

    // Fetch & resolve own branch log
    const secGet = await staffSecurityGetRoute(
      makeJsonReq('http://localhost/api/staff/security', 'GET', undefined, sec1Login.cookie)
    );
    expect(secGet.status).toBe(200);
    expect((await secGet.json()).logs.some((l: { id: string }) => l.id === logId)).toBe(true);

    const resolveRes = await staffSecurityPatchRoute(
      makeJsonReq('http://localhost/api/staff/security', 'PATCH', { id: logId, status: 'resolved' }, sec1Login.cookie)
    );
    expect(resolveRes.status).toBe(200);

    // Security officer A cannot read/write Branch B security logs (403 + alert)
    const crossGet = await staffSecurityGetRoute(
      makeJsonReq(`http://localhost/api/staff/security?branchId=${branchBId}`, 'GET', undefined, sec1Login.cookie)
    );
    expect(crossGet.status).toBe(403);
    const crossPost = await staffSecurityPostRoute(
      makeJsonReq(
        'http://localhost/api/staff/security',
        'POST',
        { branchId: branchBId, logType: 'patrol', notes: 'Spoofed cross-branch patrol' },
        sec1Login.cookie
      )
    );
    expect(crossPost.status).toBe(403);

    // Ordinary waiter cannot use security endpoint
    const wait1Cookie = (await loginAs('wait1@auroragrand.test', 'StaffPassword123!')).cookie;
    const waiterSec = await staffSecurityGetRoute(
      makeJsonReq('http://localhost/api/staff/security', 'GET', undefined, wait1Cookie)
    );
    expect(waiterSec.status).toBe(403);
  });

  it('5. Enforces Essential 3-seat cap (CEO excluded), concurrent seat races, suspension/session revocation, and downgrade preservation', async () => {
    const db = await getDb();

    // Essential plan allows 3 billable staff seats (verified owner CEO excluded)
    const s1 = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        { fullName: 'Olive Manager 1', email: 'm1@olivebistro.test', password: 'Password123!', role: 'manager', branchId: capBranchId },
        capCeoCookie
      )
    );
    expect(s1.status).toBe(201);
    const s1Id = (await s1.json()).id;

    // Leave 2 seats filled out of 3, then fire TWO concurrent requests for seat #3!
    const [r2A, r2B] = await Promise.all([
      managerEmpPostRoute(
        makeJsonReq(
          'http://localhost/api/manager/employees',
          'POST',
          { fullName: 'Olive Cashier A', email: 'cA@olivebistro.test', password: 'Password123!', role: 'cashier', branchId: capBranchId },
          capCeoCookie
        )
      ),
      managerEmpPostRoute(
        makeJsonReq(
          'http://localhost/api/manager/employees',
          'POST',
          { fullName: 'Olive Cashier B', email: 'cB@olivebistro.test', password: 'Password123!', role: 'cashier', branchId: capBranchId },
          capCeoCookie
        )
      ),
    ]);
    // Both fit because seats went 1 -> 2 -> 3!
    expect(r2A.status).toBe(201);
    expect(r2B.status).toBe(201);

    // Now at 3/3 (CEO excluded!). 4th direct creation AND invitation must fail with 403 STAFF_LIMIT_REACHED
    const s4 = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        { fullName: 'Olive Overflow 4', email: 'ov4@olivebistro.test', password: 'Password123!', role: 'waiter', branchId: capBranchId },
        capCeoCookie
      )
    );
    expect(s4.status).toBe(403);
    expect((await s4.json()).code).toBe('STAFF_LIMIT_REACHED');

    const invOverflow = await managerInvitePostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees/invitations',
        'POST',
        { fullName: 'Olive Invited 4', email: 'inv4@olivebistro.test', role: 'waiter', branchId: capBranchId },
        capCeoCookie
      )
    );
    expect(invOverflow.status).toBe(403);

    // Login Olive Manager 1, verify session works, then suspend Olive Manager 1 -> frees 1 seat AND kills their session
    const m1Login = await loginAs('m1@olivebistro.test', 'Password123!');
    expect(m1Login.status).toBe(200);

    const suspendM1 = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: s1Id, status: 'suspended', reason: 'Temporary leave' },
        capCeoCookie
      )
    );
    expect(suspendM1.status).toBe(200);

    // Existing session cookie rejected immediately (/me returns null user; protected routes return 401)
    expect((await (await authMeRoute(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, m1Login.cookie))).json()).user).toBeNull();
    expect((await managerOverviewRoute(makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, m1Login.cookie))).status).toBe(401);

    // Re-login while suspended also fails
    const m1ReloginSuspended = await loginAs('m1@olivebistro.test', 'Password123!');
    expect(m1ReloginSuspended.status).toBe(403);

    // Concurrent race at remaining 1 seat (used=2, max=3): one succeeds, one fails with 403!
    const [raceWinOrLose1, raceWinOrLose2] = await Promise.all([
      managerEmpPostRoute(
        makeJsonReq(
          'http://localhost/api/manager/employees',
          'POST',
          { fullName: 'Race Hire X', email: 'racex@olivebistro.test', password: 'Password123!', role: 'security', branchId: capBranchId },
          capCeoCookie
        )
      ),
      managerEmpPostRoute(
        makeJsonReq(
          'http://localhost/api/manager/employees',
          'POST',
          { fullName: 'Race Hire Y', email: 'racey@olivebistro.test', password: 'Password123!', role: 'waiter', branchId: capBranchId },
          capCeoCookie
        )
      ),
    ]);
    const statuses = [raceWinOrLose1.status, raceWinOrLose2.status].sort();
    expect(statuses).toEqual([201, 403]);

    // Attempting to reactivate suspended M1 while at 3/3 is blocked
    const reactivateBlocked = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: s1Id, status: 'active' },
        capCeoCookie
      )
    );
    expect(reactivateBlocked.status).toBe(403);

    // Downgrade over-quota check on Main business (Aurora has >10 staff, Super Admin sets plan -> 'essential' (3 seats)):
    // Existing Aurora staff must ALL remain active (zero silent deactivation!), while new hires are blocked!
    const beforeAuroraActive = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM employees WHERE business_id = ? AND status = 'active'`)
      .get(bizId)) as { cnt: number };
    expect(beforeAuroraActive.cnt).toBeGreaterThan(5);

    const downgradeRes = await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizId}`,
        'PATCH',
        { action: 'change_plan', planCode: 'essential', reason: 'Downgrade preservation test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizId }) }
    );
    expect(downgradeRes.status).toBe(200);

    const afterAuroraActive = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM employees WHERE business_id = ? AND status = 'active'`)
      .get(bizId)) as { cnt: number };
    expect(afterAuroraActive.cnt).toBe(beforeAuroraActive.cnt);

    const ovOverQuota = await ceoOverviewRoute(
      makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, ceoCookie)
    );
    expect((await ovOverQuota.json()).workforceSummary.overStaffLimit).toBe(true);

    const newHireOverDowngrade = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        { fullName: 'Blocked Post Downgrade', email: 'blocked-down@auroragrand.test', password: 'Password123!', role: 'waiter', branchId: branchAId },
        ceoCookie
      )
    );
    expect(newHireOverDowngrade.status).toBe(403);

    // Upgrade back to Enterprise so remaining tests proceed unhindered
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizId}`,
        'PATCH',
        { action: 'change_plan', planCode: 'enterprise', reason: 'Restore enterprise' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizId }) }
    );

    // Last verified CEO cannot be demoted, suspended, terminated, or archived via employees PATCH
    const demoteCeo = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: capCeoEmpId, role: 'manager' },
        capCeoCookie
      )
    );
    expect(demoteCeo.status).toBe(403);
    const archiveCeo = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: capCeoEmpId, status: 'archived' },
        capCeoCookie
      )
    );
    expect(archiveCeo.status).toBe(403);
  });

  it('6. Blocks cross-branch / cross-business employee tampering, protects CEO HR records, and completes verified 2-step Ownership Transfer', async () => {
    const db = await getDb();

    // Cross-business employee PATCH rejected
    const crossBizPatch = await managerEmpPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: otherWaiterEmpId, status: 'suspended' },
        ceoCookie
      )
    );
    expect(crossBizPatch.status).toBe(403);

    // Cross-branch employee create by Branch A Manager targeting Branch B rejected
    const bmaCookie = (await loginAs('bma@auroragrand.test', 'Password123!')).cookie;
    const crossBranchEmp = await managerEmpPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Cross Branch Rogue',
          email: 'rogue-branch@auroragrand.test',
          password: 'Password123!',
          role: 'waiter',
          branchId: branchBId,
        },
        bmaCookie
      )
    );
    expect(crossBranchEmp.status).toBe(403);

    // General Manager cannot tamper with CEO's HR profile
    const gmCookie = (await loginAs('gm@auroragrand.test', 'Password123!')).cookie;
    const gmHrOnCeo = await managerHrPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'PATCH',
        { kind: 'employee_hr_profile', employeeId: ceoEmpId, baseSalary: 1 },
        gmCookie
      )
    );
    expect(gmHrOnCeo.status).toBe(403);

    // Suspend -> Reactivate -> verify old session cookie NEVER comes back to life
    const gmUserRow = (await db
      .prepare(`SELECT e.id AS emp_id, u.id AS user_id FROM employees e JOIN users u ON u.id = e.user_id WHERE LOWER(u.email) = 'gm@auroragrand.test'`)
      .get()) as { emp_id: string; user_id: string };

    await managerEmpPatchRoute(
      makeJsonReq('http://localhost/api/manager/employees', 'PATCH', { id: gmUserRow.emp_id, status: 'suspended', reason: 'Audit check' }, ceoCookie)
    );
    expect((await (await authMeRoute(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, gmCookie))).json()).user).toBeNull();
    expect((await managerOverviewRoute(makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, gmCookie))).status).toBe(401);

    await managerEmpPatchRoute(
      makeJsonReq('http://localhost/api/manager/employees', 'PATCH', { id: gmUserRow.emp_id, status: 'active', reason: 'Restored' }, ceoCookie)
    );
    // Stale cookie BEFORE suspension remains permanently rejected!
    expect((await (await authMeRoute(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, gmCookie))).json()).user).toBeNull();
    expect((await managerOverviewRoute(makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, gmCookie))).status).toBe(401);

    // Fresh login succeeds cleanly
    const gmFresh = await loginAs('gm@auroragrand.test', 'Password123!');
    expect(gmFresh.status).toBe(200);

    // Verified 2-step Ownership Transfer: Folake -> Kunle General Manager
    // Wrong CEO password fails
    const badPwInit = await ceoOwnershipTransferPostRoute(
      makeJsonReq(
        'http://localhost/api/ceo/ownership-transfer',
        'POST',
        { action: 'initiate', targetEmployeeId: gmUserRow.emp_id, currentPassword: 'WrongPassword!', reason: 'Succession' },
        ceoCookie
      )
    );
    expect(badPwInit.status).toBe(403);

    // PHC-AUD-01: Ownership Transfer OTP is cryptographic, never exposed in HTTP response, mailed to verified owner email, and locks after 5 wrong guesses
    let capturedTransferCode = '';
    setWorkforceTestObserver({
      onOwnershipTransferCode: ({ verificationCode }) => {
        capturedTransferCode = verificationCode;
      },
    });
    const firstInit = await ceoOwnershipTransferPostRoute(
      makeJsonReq(
        'http://localhost/api/ceo/ownership-transfer',
        'POST',
        { action: 'initiate', targetEmployeeId: gmUserRow.emp_id, currentPassword: 'CeoPassword2027!', reason: 'Lockout threshold test' },
        ceoCookie
      )
    );
    expect(firstInit.status).toBe(201);
    const firstInitJson = await firstInit.json();
    expect(firstInitJson.transferId).toBeTruthy();
    expect(firstInitJson.verificationCode).toBeUndefined();
    expect(capturedTransferCode).toMatch(/^\d{6}$/);
    const lockedTransferCode = capturedTransferCode;

    // 4 wrong code attempts increment failed_attempts -> 5th attempt locks transfer permanently
    for (let attempt = 1; attempt <= 4; attempt++) {
      const badTry = await ceoOwnershipTransferPostRoute(
        makeJsonReq(
          'http://localhost/api/ceo/ownership-transfer',
          'POST',
          { action: 'complete', transferId: firstInitJson.transferId, verificationCode: '000000' },
          ceoCookie
        )
      );
      expect(badTry.status).toBe(403);
    }
    const fifthBadTry = await ceoOwnershipTransferPostRoute(
      makeJsonReq(
        'http://localhost/api/ceo/ownership-transfer',
        'POST',
        { action: 'complete', transferId: firstInitJson.transferId, verificationCode: '000000' },
        ceoCookie
      )
    );
    expect(fifthBadTry.status).toBe(423);

    // Rate limit or locked status refuses even the real OTP afterwards
    const lockedRealAttempt = await ceoOwnershipTransferPostRoute(
      makeJsonReq(
        'http://localhost/api/ceo/ownership-transfer',
        'POST',
        { action: 'complete', transferId: firstInitJson.transferId, verificationCode: lockedTransferCode },
        ceoCookie
      )
    );
    expect([423, 429]).toContain(lockedRealAttempt.status);

    // Clear rate-limit bucket in test DB to verify clean re-initiation & atomic completion
    await db.prepare(`DELETE FROM auth_rate_limit_buckets`).run();

    const validInit = await ceoOwnershipTransferPostRoute(
      makeJsonReq(
        'http://localhost/api/ceo/ownership-transfer',
        'POST',
        { action: 'initiate', targetEmployeeId: gmUserRow.emp_id, currentPassword: 'CeoPassword2027!', reason: 'Executive Board Succession' },
        ceoCookie
      )
    );
    expect(validInit.status).toBe(201);
    const initJson = await validInit.json();
    expect(initJson.transferId).toBeTruthy();
    expect(initJson.verificationCode).toBeUndefined();
    expect(capturedTransferCode).toMatch(/^\d{6}$/);
    const validOtpCode = capturedTransferCode;
    setWorkforceTestObserver(null);

    // Invalid verification code fails cleanly with 403
    const badCodeComplete = await ceoOwnershipTransferPostRoute(
      makeJsonReq(
        'http://localhost/api/ceo/ownership-transfer',
        'POST',
        { action: 'complete', transferId: initJson.transferId, verificationCode: '000000' },
        ceoCookie
      )
    );
    expect(badCodeComplete.status).toBe(403);

    // Complete transfer atomically with real emailed OTP
    const completeRes = await ceoOwnershipTransferPostRoute(
      makeJsonReq(
        'http://localhost/api/ceo/ownership-transfer',
        'POST',
        { action: 'complete', transferId: initJson.transferId, verificationCode: validOtpCode },
        ceoCookie
      )
    );
    expect(completeRes.status).toBe(200);
    const completeJson = await completeRes.json();
    expect(completeJson.newOwnerUserId).toBe(gmUserRow.user_id);
    expect(completeJson.previousOwnerUserId).toBe(ceoUserId);

    // Both old CEO & new CEO cookies from before transfer are revoked
    expect((await ceoOverviewRoute(makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, ceoCookie))).status).toBe(401);
    expect((await managerOverviewRoute(makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, gmFresh.cookie))).status).toBe(401);

    // New owner logs into CEO Command Portal cleanly
    const newCeoLogin = await loginAs('gm@auroragrand.test', 'Password123!', 'ceo');
    expect(newCeoLogin.status).toBe(200);
    const newCeoOv = await ceoOverviewRoute(
      makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, newCeoLogin.cookie)
    );
    expect(newCeoOv.status).toBe(200);
    expect((await newCeoOv.json()).business.owner_user_id).toBe(gmUserRow.user_id);

    // Former CEO can NO LONGER log into CEO portal or access /api/ceo/*
    const oldOwnerCeoLogin = await loginAs('ceo@auroragrand.test', 'CeoPassword2027!', 'ceo');
    expect(oldOwnerCeoLogin.status).toBe(403);
    const oldOwnerStaffLogin = await loginAs('ceo@auroragrand.test', 'CeoPassword2027!');
    expect(oldOwnerStaffLogin.status).toBe(200);
    const oldOwnerDeniedCeo = await ceoOverviewRoute(
      makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, oldOwnerStaffLogin.cookie)
    );
    expect(oldOwnerDeniedCeo.status).toBe(403);
  });

  it('7. Renders Phase C UI panels and enforces non-hacking frontend portal isolation markers', () => {
    const workforceHtml = renderToStaticMarkup(
      React.createElement(WorkforceManagementPanel, {
        isCeo: true,
        callerUserId: ceoUserId,
        callerRole: 'ceo',
        callerPermissions: Object.values(PERMISSIONS),
        branches: [{ id: branchAId, name: 'Aurora Lekki', code: 'LKK', status: 'active' }],
        departments: [{ id: deptReceptionAId, name: 'Front Desk', type: 'reception', branch_id: branchAId, branch_name: 'Aurora Lekki', is_active: 1 }],
        initialEmployees: [],
        initialSummary: null,
        salesByEmployee: [],
        currency: 'NGN',
      })
    );
    expect(workforceHtml).toContain('Individual Employee Directory');

    const transferHtml = renderToStaticMarkup(
      React.createElement(OwnershipTransferPanel, {
        employees: [],
        pendingTransfer: null,
      })
    );
    expect(transferHtml).toContain('Business Ownership Transfer');

    const auditHtml = renderToStaticMarkup(
      React.createElement(AuditLogsPanel, {
        branches: [{ id: branchAId, name: 'Aurora Lekki' }],
      })
    );
    expect(auditHtml).toContain('Immutable Enterprise Audit History');

    const securityHtml = renderToStaticMarkup(
      React.createElement(SecurityOperationsPanel, { branchId: branchAId })
    );
    expect(securityHtml).toContain('Security');

    // Verify all portals enforce cross-portal guard & no infinite loader on role/portal mismatch
    for (const portalFile of [
      'src/app/ceo/page.tsx',
      'src/app/manager/page.tsx',
      'src/app/staff/page.tsx',
      'src/app/accountant/page.tsx',
      'src/app/rider/page.tsx',
      'src/app/customer/page.tsx',
      'src/app/super-admin/page.tsx',
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), portalFile), 'utf8');
      expect(src).toContain('resolveAuthorizedPortalPath');
    }
  });
});
