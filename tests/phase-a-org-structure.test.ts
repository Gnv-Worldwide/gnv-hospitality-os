import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase-a-${Date.now()}.db`);
const LEGACY_REBUILD_DB_PATH = path.join(os.tmpdir(), `gnv-phase-a-legacy-${Date.now()}.db`);
const LEGACY_ABORT_DB_PATH = path.join(os.tmpdir(), `gnv-phase-a-legacy-abort-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import { hashPassword } from '@/lib/auth/crypto';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { SQLITE_SCHEMA_SQL } from '@/lib/db/schema';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { registerRider } from '@/lib/domain/delivery';
import { countBillableActiveStaff, getBusinessSubscriptionSummary } from '@/lib/saas/subscriptions';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { GET as riderWorkspaceRoute } from '@/app/api/rider/workspace/route';
import { POST as createBranchRoute } from '@/app/api/manager/branches/route';
import { GET as listDepartmentsRoute, POST as createDepartmentRoute, PATCH as patchDepartmentRoute } from '@/app/api/manager/departments/route';
import { GET as listRidersRoute, POST as createRiderRoute, PATCH as patchRiderRoute } from '@/app/api/manager/delivery/riders/route';
import { GET as listEmployeesRoute, POST as createEmployeeRoute, PATCH as patchEmployeeRoute } from '@/app/api/manager/employees/route';
import { GET as getLossPreventionRoute, PATCH as patchLossPreventionRoute } from '@/app/api/manager/loss-prevention/route';
import { GET as overviewRoute } from '@/app/api/super-admin/overview/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Phase A: Single-Owner Governance, Canonical Seats, Lifecycle Triggers, FK Protection & Audit Immutability', () => {
  let bizId = '';
  let branchId = '';
  let ownerUserId = '';
  let ownerEmployeeId = '';
  let ceoCookie = '';
  let managerCookie = '';
  let superAdminCookie = '';

  let riderId = '';
  let riderUserId = '';
  let riderEmpId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Register Essential business (max_staff = 3, max_branches = 1)
    const regRes = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Savanna Bistro',
        category: 'Restaurants',
        address: '12 Adeola Odeku',
        city: 'Lagos',
        ownerName: 'Chinedu Okafor',
        ownerEmail: 'owner@savannabistro.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'essential',
        startMode: 'pay_now',
      })
    );
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    bizId = regJson.business.id;
    branchId = regJson.business.primaryBranchId;

    // Activate subscription on Essential plan (max_staff = 3) so staff management unlocks
    await db
      .prepare(`UPDATE subscriptions SET status = 'active' WHERE business_id = ?`)
      .run(bizId);

    const bizRow = (await db
      .prepare(`SELECT owner_user_id FROM businesses WHERE id = ?`)
      .get(bizId)) as { owner_user_id: string | null } | undefined;
    expect(bizRow?.owner_user_id).toBeTruthy();
    ownerUserId = String(bizRow?.owner_user_id);

    const ceoEmp = (await db
      .prepare(`SELECT id FROM employees WHERE business_id = ? AND user_id = ? AND role = 'ceo'`)
      .get(bizId, ownerUserId)) as { id: string } | undefined;
    expect(ceoEmp?.id).toBeTruthy();
    ownerEmployeeId = String(ceoEmp?.id);

    const ceoLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'owner@savannabistro.test',
        password: 'Password123!',
      })
    );
    expect(ceoLogin.status).toBe(200);
    ceoCookie = ceoLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  afterAll(async () => {
    await closeDbForTest();
    for (const p of [TEST_DB_PATH, LEGACY_REBUILD_DB_PATH, LEGACY_ABORT_DB_PATH]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore cleanup failure
      }
    }
  });

  it('rejects creating multiple branches during pay_now registration above plan cap', async () => {
    const res = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Too Many Branches Hotel',
        category: 'Hotels',
        address: '10 Marina',
        city: 'Lagos',
        branchCount: 2,
        ownerName: 'Adaeze Obi',
        ownerEmail: 'adaeze@toomany.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'essential',
        startMode: 'pay_now',
      })
    );
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('BRANCH_LIMIT_REACHED');
  });

  it('exempts ONLY the verified owner from seats, blocks secondary CEOs, and counts anomalies', async () => {
    const db = await getDb();
    expect(await countBillableActiveStaff(db, bizId)).toBe(0);

    // Creating a second CEO via /api/manager/employees must fail even when called by the CEO
    const createSecondCeo = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Fake Second CEO',
          email: 'fakeceo@savannabistro.test',
          password: 'Password123!',
          role: 'ceo',
          branchId,
        },
        ceoCookie
      )
    );
    expect(createSecondCeo.status).toBe(403);
    expect((await createSecondCeo.json()).code).toBe('FORBIDDEN_ROLE_ESCALATION');

    // Add 1 operational Branch Manager -> takes 1 of 3 paid seats (and can execute delivery rider operations)
    const addWaiter = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Seyi Branch Manager',
          email: 'seyi@savannabistro.test',
          password: 'Password123!',
          role: 'branch_manager',
          branchId,
        },
        ceoCookie
      )
    );
    expect(addWaiter.status).toBe(201);
    const waiterEmpId = (await addWaiter.json()).id as string;
    expect(await countBillableActiveStaff(db, bizId)).toBe(1);

    await db
      .prepare(`UPDATE users SET must_change_password = 0, email_verified = 1 WHERE email = 'seyi@savannabistro.test'`)
      .run();
    const mgrLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'seyi@savannabistro.test',
        password: 'Password123!',
      })
    );
    expect(mgrLogin.status).toBe(200);
    managerCookie = mgrLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(managerCookie).toBeTruthy();

    // Promoting an existing staff member to CEO must fail
    const promoteToCeo = await patchEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: waiterEmpId, role: 'ceo' },
        ceoCookie
      )
    );
    expect(promoteToCeo.status).toBe(403);
    expect((await promoteToCeo.json()).code).toBe('FORBIDDEN_ROLE_ESCALATION');

    // Attempting to suspend/archive the verified business owner fails cleanly
    const archiveOwner = await patchEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: ownerEmployeeId, status: 'archived' },
        ceoCookie
      )
    );
    expect(archiveOwner.status).toBe(403);

    // Anomalous DB row with role = 'ceo' whose user_id !== businesses.owner_user_id must STILL count as a paid seat
    const rogueCeoUserId = newId('usr');
    const rogueCeoEmpId = newId('emp');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type)
         VALUES (?, ?, '+2348000000999', ?, 'Rogue Legacy CEO', 'ceo')`
      )
      .run(rogueCeoUserId, 'rogue.ceo@savannabistro.test', hashPassword('Password123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
         VALUES (?, ?, ?, ?, NULL, 'ceo', 'ROG-01', '[]')`
      )
      .run(rogueCeoEmpId, rogueCeoUserId, bizId, branchId);

    expect(await countBillableActiveStaff(db, bizId)).toBe(2);

    // Archive rogue record via API so remaining tests have clean baseline
    const archiveRogue = await patchEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: rogueCeoEmpId, status: 'archived' },
        ceoCookie
      )
    );
    expect(archiveRogue.status).toBe(200);
    expect(await countBillableActiveStaff(db, bizId)).toBe(1);
  });

  it('counts business_owned riders without double counting, enforces quota across employees/riders, and frees archived seats', async () => {
    const db = await getDb();

    // Seat 2: create an in-house delivery rider (operational Branch Manager)
    const r1Res = await createRiderRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'POST',
        {
          fullName: 'Musa Dispatch',
          phone: '+2348011112222',
          email: 'musa.rider@savannabistro.test',
          password: 'Password123!',
          vehicleType: 'motorcycle',
        },
        managerCookie
      )
    );
    expect(r1Res.status).toBe(201);
    const r1Json = await r1Res.json();
    riderId = r1Json.rider.id;
    riderUserId = r1Json.rider.user_id;

    // Must count as 1 rider seat (NOT 2!), bringing total active staff from 1 -> 2
    expect(await countBillableActiveStaff(db, bizId)).toBe(2);
    const riderEmp = (await db
      .prepare(`SELECT id, status FROM employees WHERE business_id = ? AND user_id = ?`)
      .get(bizId, riderUserId)) as { id: string; status: string } | undefined;
    expect(riderEmp?.status).toBe('active');
    riderEmpId = String(riderEmp?.id);

    // External pool riders must NOT consume the business staff limit
    await registerRider(db, {
      riderType: 'external_pool',
      fullName: 'External Pool Rider',
      phone: '+2348011113333',
      email: 'ext.pool@gnvworldwide.test',
      password: 'Password123!',
    });
    expect(await countBillableActiveStaff(db, bizId)).toBe(2);

    // Seat 3: add 1 more kitchen employee -> reaches 3/3 Essential cap
    const chefRes = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Chef Amara',
          email: 'amara@savannabistro.test',
          password: 'Password123!',
          role: 'kitchen',
          branchId,
        },
        ceoCookie
      )
    );
    expect(chefRes.status).toBe(201);
    const chefEmpId = (await chefRes.json()).id as string;
    expect(await countBillableActiveStaff(db, bizId)).toBe(3);

    // Super Admin overview and subscription summary both report exact 3 active non-owner seats
    const summary = await getBusinessSubscriptionSummary(db, bizId);
    expect(summary.usage.activeStaff).toBe(3);
    const saRes = await overviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, superAdminCookie));
    expect(saRes.status).toBe(200);
    const saJson = await saRes.json();
    const savannaRow = (saJson.businesses as Array<{ id: string; staff_count: number }>).find((b) => b.id === bizId);
    expect(Number(savannaRow?.staff_count)).toBe(3);

    // 4th seat via employees AND via riders are both rejected
    const extraEmp = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        { fullName: 'Extra Bartender', email: 'extra@savannabistro.test', password: 'Password123!', role: 'bar', branchId },
        ceoCookie
      )
    );
    expect(extraEmp.status).toBe(403);
    expect((await extraEmp.json()).code).toBe('STAFF_LIMIT_REACHED');

    const extraRider = await createRiderRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'POST',
        {
          fullName: 'Extra Rider',
          phone: '+2348011114444',
          email: 'extra.rider@savannabistro.test',
          password: 'Password123!',
        },
        managerCookie
      )
    );
    expect(extraRider.status).toBe(403);
    expect((await extraRider.json()).code).toBe('STAFF_LIMIT_REACHED');

    // Rider logs in cleanly and completes mandatory first-login activation; archiving rider revokes sessions
    const riderLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'musa.rider@savannabistro.test',
        password: 'Password123!',
      })
    );
    expect(riderLogin.status).toBe(200);
    const riderChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        riderLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    expect(riderChg.status).toBe(200);
    const riderCookie = riderChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    const beforeSess = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ? AND revoked_at IS NULL`)
      .get(riderUserId)) as { cnt: number };
    expect(beforeSess.cnt).toBeGreaterThan(0);

    const archiveRiderEmp = await patchEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: riderEmpId, status: 'archived' },
        ceoCookie
      )
    );
    expect(archiveRiderEmp.status).toBe(200);
    expect(await countBillableActiveStaff(db, bizId)).toBe(2);

    const archivedEmpRow = (await db
      .prepare(`SELECT status, archived_at, archived_by_user_id FROM employees WHERE id = ?`)
      .get(riderEmpId)) as { status: string; archived_at: string | null; archived_by_user_id: string | null };
    expect(archivedEmpRow.status).toBe('archived');
    expect(archivedEmpRow.archived_at).toBeTruthy();
    expect(archivedEmpRow.archived_by_user_id).toBe(ownerUserId);

    const afterSess = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ? AND revoked_at IS NULL`)
      .get(riderUserId)) as { cnt: number };
    expect(afterSess.cnt).toBe(0);
    const suspendedRiderRow = (await db
      .prepare(`SELECT account_status FROM riders WHERE id = ?`)
      .get(riderId)) as { account_status: string };
    expect(suspendedRiderRow.account_status).toBe('suspended');

    // Fill the freed 3rd seat with Extra Bartender -> succeeds!
    const fillFreedSeat = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        { fullName: 'Extra Bartender', email: 'extra@savannabistro.test', password: 'Password123!', role: 'bar', branchId },
        ceoCookie
      )
    );
    expect(fillFreedSeat.status).toBe(201);
    expect(await countBillableActiveStaff(db, bizId)).toBe(3);

    // Trying to reactivate archived rider while 3/3 seats are full MUST fail with STAFF_LIMIT_REACHED
    const reactivateRiderBlocked = await patchRiderRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'PATCH',
        { riderId, accountStatus: 'active' },
        managerCookie
      )
    );
    expect(reactivateRiderBlocked.status).toBe(403);
    expect((await reactivateRiderBlocked.json()).code).toBe('STAFF_LIMIT_REACHED');

    // Archive Chef Amara, then reactivate rider -> succeeds and re-activates employees link
    await patchEmployeeRoute(
      makeJsonReq('http://localhost/api/manager/employees', 'PATCH', { id: chefEmpId, status: 'archived' }, ceoCookie)
    );
    const reactivateRiderOk = await patchRiderRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'PATCH',
        { riderId, accountStatus: 'active' },
        managerCookie
      )
    );
    expect(reactivateRiderOk.status).toBe(200);
    const reactivatedEmpRow = (await db
      .prepare(`SELECT status FROM employees WHERE id = ?`)
      .get(riderEmpId)) as { status: string };
    expect(reactivatedEmpRow.status).toBe('active');
    expect(riderCookie).toBeTruthy();
  });

  it('synchronises users.is_active when suspending a rider via delivery API and reactivating via employee PATCH without un-revoking old sessions', async () => {
    const db = await getDb();

    // Verify customer user remains isolated / untouched
    const custId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, email, password_hash, full_name, portal_type, is_active, email_verified)
         VALUES (?, 'isolated.customer@test.local', ?, 'Customer Unrelated', 'customer', 1, 1)`
      )
      .run(custId, hashPassword('Password123!'));

    // 1. Rider logs in cleanly before suspension
    const loginBefore = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'musa.rider@savannabistro.test',
        password: 'ActivePassword123!',
      })
    );
    expect(loginBefore.status).toBe(200);
    const oldRiderCookie = loginBefore.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(oldRiderCookie).toBeTruthy();

    const meBefore = await riderWorkspaceRoute(makeJsonReq('http://localhost/api/rider/workspace', 'GET', undefined, oldRiderCookie));
    expect(meBefore.status).toBe(200);

    // 2. Suspend rider via delivery admin workflow -> users.is_active becomes 0 & old session revoked
    const suspendRes = await patchRiderRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'PATCH',
        { riderId, accountStatus: 'suspended' },
        managerCookie
      )
    );
    expect(suspendRes.status).toBe(200);

    const userWhileSuspended = (await db
      .prepare(`SELECT is_active FROM users WHERE id = ?`)
      .get(riderUserId)) as { is_active: number };
    const empWhileSuspended = (await db
      .prepare(`SELECT status FROM employees WHERE id = ?`)
      .get(riderEmpId)) as { status: string };
    const riderWhileSuspended = (await db
      .prepare(`SELECT account_status FROM riders WHERE id = ?`)
      .get(riderId)) as { account_status: string };
    expect(userWhileSuspended.is_active).toBe(0);
    expect(empWhileSuspended.status).toBe('suspended');
    expect(riderWhileSuspended.account_status).toBe('suspended');

    const meWhileSuspended = await riderWorkspaceRoute(makeJsonReq('http://localhost/api/rider/workspace', 'GET', undefined, oldRiderCookie));
    expect(meWhileSuspended.status).toBe(401);

    // 3. Reactivate the same rider via PATCH /api/manager/employees -> synchronises employees, riders, AND users.is_active = 1
    const reactivateViaEmp = await patchEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: riderEmpId, status: 'active' },
        ceoCookie
      )
    );
    expect(reactivateViaEmp.status).toBe(200);

    const userAfterReactivate = (await db
      .prepare(`SELECT is_active FROM users WHERE id = ?`)
      .get(riderUserId)) as { is_active: number };
    const empAfterReactivate = (await db
      .prepare(`SELECT status FROM employees WHERE id = ?`)
      .get(riderEmpId)) as { status: string };
    const riderAfterReactivate = (await db
      .prepare(`SELECT account_status FROM riders WHERE id = ?`)
      .get(riderId)) as { account_status: string };
    expect(empAfterReactivate.status).toBe('active');
    expect(riderAfterReactivate.account_status).toBe('active');
    expect(userAfterReactivate.is_active).toBe(1);

    // 4. Old revoked session cookie MUST remain rejected (never un-revoked)
    const oldSessionReuse = await riderWorkspaceRoute(makeJsonReq('http://localhost/api/rider/workspace', 'GET', undefined, oldRiderCookie));
    expect(oldSessionReuse.status).toBe(401);

    // 5. Normal login succeeds cleanly with fresh session
    const loginAfter = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'musa.rider@savannabistro.test',
        password: 'ActivePassword123!',
      })
    );
    expect(loginAfter.status).toBe(200);
    const freshRiderCookie = loginAfter.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(freshRiderCookie).toBeTruthy();

    const meAfter = await riderWorkspaceRoute(makeJsonReq('http://localhost/api/rider/workspace', 'GET', undefined, freshRiderCookie));
    expect(meAfter.status).toBe(200);

    // Confirm unrelated customer record untouched
    const custRow = (await db.prepare(`SELECT is_active, portal_type FROM users WHERE id = ?`).get(custId)) as {
      is_active: number;
      portal_type: string;
    };
    expect(custRow.is_active).toBe(1);
    expect(custRow.portal_type).toBe('customer');
  });

  it('enforces branch/department status<->is_active sync triggers, RESTRICT FKs, immutable audit_logs, and transactional LP route', async () => {
    const db = await getDb();

    // Status <-> is_active trigger sync on branches
    await db.prepare(`UPDATE branches SET status = 'temporarily_closed' WHERE id = ?`).run(branchId);
    let br = (await db.prepare(`SELECT status, is_active FROM branches WHERE id = ?`).get(branchId)) as {
      status: string;
      is_active: number;
    };
    expect(br.status).toBe('temporarily_closed');
    expect(br.is_active).toBe(0);

    await db.prepare(`UPDATE branches SET is_active = 1 WHERE id = ?`).run(branchId);
    br = (await db.prepare(`SELECT status, is_active FROM branches WHERE id = ?`).get(branchId)) as {
      status: string;
      is_active: number;
    };
    expect(br.status).toBe('active');
    expect(br.is_active).toBe(1);

    // Status <-> is_active trigger sync on departments + API list excludes CEO from staff_count
    const deptsRes = await listDepartmentsRoute(
      makeJsonReq('http://localhost/api/manager/departments', 'GET', undefined, ceoCookie)
    );
    expect(deptsRes.status).toBe(200);
    const createdDeptRes = await createDepartmentRoute(
      makeJsonReq(
        'http://localhost/api/manager/departments',
        'POST',
        { branchId, name: 'Test Pastry Unit', type: 'kitchen' },
        ceoCookie
      )
    );
    expect(createdDeptRes.status).toBe(201);
    const deptId = (await createdDeptRes.json()).id as string;

    await patchDepartmentRoute(
      makeJsonReq('http://localhost/api/manager/departments', 'PATCH', { id: deptId, isActive: false }, ceoCookie)
    );
    const deptRow = (await db.prepare(`SELECT status, is_active FROM departments WHERE id = ?`).get(deptId)) as {
      status: string;
      is_active: number;
    };
    expect(deptRow.status).toBe('inactive');
    expect(deptRow.is_active).toBe(0);

    // Historical ON DELETE RESTRICT: deleting a branch with employees/departments fails instead of cascading
    await expect(db.prepare(`DELETE FROM branches WHERE id = ?`).run(branchId)).rejects.toThrow();

    // Immutable audit_logs triggers block UPDATE & DELETE
    const anyAudit = (await db
      .prepare(`SELECT id FROM audit_logs WHERE business_id = ? LIMIT 1`)
      .get(bizId)) as { id: string } | undefined;
    expect(anyAudit?.id).toBeTruthy();
    await expect(
      db.prepare(`UPDATE audit_logs SET action = 'tampered' WHERE id = ?`).run(anyAudit!.id)
    ).rejects.toThrow(/immutable/i);
    await expect(db.prepare(`DELETE FROM audit_logs WHERE id = ?`).run(anyAudit!.id)).rejects.toThrow(/immutable/i);

    // Transactional Loss Prevention endpoint executes inside withTenantTransaction cleanly
    const lpGet = await getLossPreventionRoute(
      makeJsonReq('http://localhost/api/manager/loss-prevention', 'GET', undefined, ceoCookie)
    );
    expect(lpGet.status).toBe(200);
    const lpJson = await lpGet.json();
    expect(Array.isArray(lpJson.auditLogs)).toBe(true);
    expect(lpJson.auditLogs.length).toBeGreaterThan(0);

    await db
      .prepare(
        `INSERT INTO loss_prevention_alerts (id, business_id, branch_id, risk_level, alert_type, explanation)
         VALUES ('lpa_test_1', ?, ?, 'medium', 'void_spike', 'Test alert')`
      )
      .run(bizId, branchId);
    const lpPatchBlocked = await patchLossPreventionRoute(
      makeJsonReq(
        'http://localhost/api/manager/loss-prevention',
        'PATCH',
        { alertId: 'lpa_test_1', investigationStatus: 'resolved', resolutionNotes: 'Verified receipt' },
        ceoCookie
      )
    );
    expect(lpPatchBlocked.status).toBe(403);
    expect((await lpPatchBlocked.json()).code).toBe('PLAN_FEATURE_RESTRICTED');

    const subRow = (await db
      .prepare(`SELECT id, features_json FROM subscriptions WHERE business_id = ?`)
      .get(bizId)) as { id: string; features_json: string };
    const nextFeatures = [...JSON.parse(subRow.features_json || '[]'), 'audit_logs'];
    await db
      .prepare(`UPDATE subscriptions SET features_json = ? WHERE id = ?`)
      .run(JSON.stringify(nextFeatures), subRow.id);

    const lpPatch = await patchLossPreventionRoute(
      makeJsonReq(
        'http://localhost/api/manager/loss-prevention',
        'PATCH',
        { alertId: 'lpa_test_1', investigationStatus: 'resolved', resolutionNotes: 'Verified receipt' },
        ceoCookie
      )
    );
    expect(lpPatch.status).toBe(200);

    // Verify Migration 020 SQL static contract and no automatic ensurePgReady 020 execution
    const migration020Path = path.resolve(
      process.cwd(),
      'supabase/migrations/020_enterprise_org_lifecycle_and_audit_immutability.sql'
    );
    const sql020 = fs.readFileSync(migration020Path, 'utf8');
    expect(sql020).toContain('idx_employees_one_ceo_per_business');
    expect(sql020).toContain('RAISE EXCEPTION');
    expect(sql020).toContain('trg_audit_logs_immutable');
    expect(sql020).toContain("business_id = NULLIF(current_setting('app.current_business_id', true), '')");
    expect(sql020).toContain('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.audit_logs FROM hospitality_rls_enforced');
    expect(sql020).not.toMatch(/business_id\s+IS\s+NULL/i);

    const clientSource = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/db/client.ts'), 'utf8');
    expect(clientSource).not.toContain('020_enterprise_org_lifecycle_and_audit_immutability');

    // Also silence unused import check on listEmployeesRoute / listRidersRoute / createBranchRoute
    const listEmpRes = await listEmployeesRoute(
      makeJsonReq('http://localhost/api/manager/employees', 'GET', undefined, ceoCookie)
    );
    expect(listEmpRes.status).toBe(200);
    const listRidersRes = await listRidersRoute(
      makeJsonReq('http://localhost/api/manager/delivery/riders', 'GET', undefined, ceoCookie)
    );
    expect(listRidersRes.status).toBe(200);
    const branchQuotaRes = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        { name: 'Quota Branch', address: '1 Banana Island', city: 'Lagos' },
        ceoCookie
      )
    );
    expect(branchQuotaRes.status).toBe(403);
    expect((await branchQuotaRes.json()).code).toBe('BRANCH_LIMIT_REACHED');
  });

  it('losslessly upgrades a legacy SQLite employees table preserving rows, indexes, and child FK integrity without demoting duplicate CEO anomalies', async () => {
    await closeDbForTest();

    // Seed a legacy pre-Phase-A SQLite database on a separate temp path
    const legacy = new DatabaseSync(LEGACY_REBUILD_DB_PATH);
    legacy.exec('PRAGMA foreign_keys = OFF;');
    legacy.exec(SQLITE_SCHEMA_SQL);
    legacy.exec('DROP TABLE employees;');
    legacy.exec(`
      CREATE TABLE employees (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
        role TEXT NOT NULL,
        employee_code TEXT NOT NULL,
        permissions_json TEXT NOT NULL DEFAULT '[]',
        job_title TEXT NOT NULL DEFAULT '',
        emergency_contact TEXT NOT NULL DEFAULT '',
        employment_type TEXT NOT NULL DEFAULT 'full_time',
        base_salary REAL NOT NULL DEFAULT 0,
        pay_frequency TEXT NOT NULL DEFAULT 'monthly',
        tax_rate_pct REAL NOT NULL DEFAULT 0,
        default_allowance REAL NOT NULL DEFAULT 0,
        default_deduction REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended', 'terminated')),
        hired_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(business_id, employee_code)
      );
      CREATE INDEX idx_employees_business ON employees(business_id, department_id);
      CREATE INDEX idx_employees_custom_test ON employees(business_id, status);
    `);

    const pw = hashPassword('Password123!');
    legacy.exec(`
      INSERT INTO businesses (id, slug, name, category) VALUES
        ('biz_single', 'single-hotel', 'Single Owner Hotel', 'Hotels'),
        ('biz_multi', 'multi-hotel', 'Multi CEO Anomaly Hotel', 'Hotels');
      INSERT INTO branches (id, business_id, name, code, address, city, state, country) VALUES
        ('br_s', 'biz_single', 'Main', 'S-01', '1 St', 'Lagos', 'Lagos', 'Nigeria'),
        ('br_m', 'biz_multi', 'Main', 'M-01', '2 St', 'Lagos', 'Lagos', 'Nigeria');
      INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES
        ('u_s_ceo', 's.ceo@test.local', '${pw}', 'Single CEO', 'ceo'),
        ('u_s_stf', 's.stf@test.local', '${pw}', 'Single Staff', 'staff'),
        ('u_m_c1', 'm.c1@test.local', '${pw}', 'Multi CEO 1', 'ceo'),
        ('u_m_c2', 'm.c2@test.local', '${pw}', 'Multi CEO 2', 'ceo');
      INSERT INTO employees (
        id, user_id, business_id, branch_id, role, employee_code,
        job_title, emergency_contact, employment_type, base_salary, pay_frequency, tax_rate_pct,
        default_allowance, default_deduction, status
      ) VALUES
        ('e_s_ceo', 'u_s_ceo', 'biz_single', 'br_s', 'ceo', 'S-001', 'Chief Executive', 'CEO NOK +2348000000001', 'full_time', 950000, 'monthly', 12.5, 50000, 0, 'active'),
        ('e_s_stf', 'u_s_stf', 'biz_single', 'br_s', 'waiter', 'S-002', 'Senior Server', 'Amina Waiter +2348099988777', 'full_time', 185000.5, 'biweekly', 7.5, 15000, 2500, 'active'),
        ('e_m_c1', 'u_m_c1', 'biz_multi', 'br_m', 'ceo', 'M-001', '', '', 'full_time', 0, 'monthly', 0, 0, 0, 'active'),
        ('e_m_c2', 'u_m_c2', 'biz_multi', 'br_m', 'ceo', 'M-002', '', '', 'full_time', 0, 'monthly', 0, 0, 0, 'active');
      INSERT INTO employee_attendance (id, business_id, branch_id, employee_id, user_id, attendance_date, status) VALUES
        ('att_1', 'biz_single', 'br_s', 'e_s_stf', 'u_s_stf', '2026-12-01', 'present');
      INSERT INTO employee_leave_requests (id, business_id, employee_id, user_id, leave_type, start_date, end_date, reason) VALUES
        ('lv_1', 'biz_single', 'e_s_stf', 'u_s_stf', 'annual', '2026-12-10', '2026-12-12', 'Family leave');
      INSERT INTO payroll_runs (id, payroll_ref, business_id, period_label, period_start, period_end) VALUES
        ('pr_1', 'PR-001', 'biz_single', 'December 2026', '2026-12-01', '2026-12-31');
      INSERT INTO payroll_items (id, payroll_run_id, business_id, employee_id, net_pay) VALUES
        ('pi_1', 'pr_1', 'biz_single', 'e_s_stf', 120000);
    `);
    legacy.close();

    // Point client.ts to legacy DB and trigger automatic Phase A upgrade
    process.env.HOSPITALITY_DB_PATH = LEGACY_REBUILD_DB_PATH;
    const upgraded = await getDb();

    const empCnt = (await upgraded.prepare(`SELECT COUNT(*) AS cnt FROM employees`).get()) as { cnt: number };
    const attCnt = (await upgraded.prepare(`SELECT COUNT(*) AS cnt FROM employee_attendance`).get()) as { cnt: number };
    const lvCnt = (await upgraded.prepare(`SELECT COUNT(*) AS cnt FROM employee_leave_requests`).get()) as { cnt: number };
    const payCnt = (await upgraded.prepare(`SELECT COUNT(*) AS cnt FROM payroll_items`).get()) as { cnt: number };
    expect(empCnt.cnt).toBe(4);
    expect(attCnt.cnt).toBe(1);
    expect(lvCnt.cnt).toBe(1);
    expect(payCnt.cnt).toBe(1);

    // Custom index preserved & new archived status permitted
    const idx = await upgraded
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_employees_custom_test'`)
      .get();
    expect(idx).toBeTruthy();

    await upgraded.prepare(`UPDATE employees SET status = 'archived' WHERE id = 'e_s_stf'`).run();
    const stfRow = (await upgraded
      .prepare(
        `SELECT status, job_title, emergency_contact, employment_type, base_salary, pay_frequency, tax_rate_pct, default_allowance, default_deduction
         FROM employees WHERE id = 'e_s_stf'`
      )
      .get()) as {
      status: string;
      job_title: string;
      emergency_contact: string;
      employment_type: string;
      base_salary: number;
      pay_frequency: string;
      tax_rate_pct: number;
      default_allowance: number;
      default_deduction: number;
    };
    expect(stfRow.status).toBe('archived');
    expect(stfRow.base_salary).toBe(185000.5);
    expect(stfRow.tax_rate_pct).toBe(7.5);
    expect(stfRow.emergency_contact).toBe('Amina Waiter +2348099988777');
    expect(stfRow.pay_frequency).toBe('biweekly');
    expect(stfRow.job_title).toBe('Senior Server');
    expect(stfRow.default_allowance).toBe(15000);
    expect(stfRow.default_deduction).toBe(2500);

    // Unambiguous business gets owner_user_id backfilled; ambiguous multi-CEO business stays NULL for manual reconciliation
    const singleBiz = (await upgraded
      .prepare(`SELECT owner_user_id FROM businesses WHERE id = 'biz_single'`)
      .get()) as { owner_user_id: string | null };
    const multiBiz = (await upgraded
      .prepare(`SELECT owner_user_id FROM businesses WHERE id = 'biz_multi'`)
      .get()) as { owner_user_id: string | null };
    expect(singleBiz.owner_user_id).toBe('u_s_ceo');
    expect(multiBiz.owner_user_id).toBeNull();

    const multiCeoRows = (await upgraded
      .prepare(`SELECT COUNT(*) AS cnt FROM employees WHERE business_id = 'biz_multi' AND role = 'ceo'`)
      .get()) as { cnt: number };
    expect(multiCeoRows.cnt).toBe(2);

    const fkCheck = await upgraded.prepare(`PRAGMA foreign_key_check`).all();
    expect(fkCheck).toEqual([]);

    await closeDbForTest();

    // Verify legacy rebuild aborts cleanly if an unmapped extra column would be dropped
    const abortDb = new DatabaseSync(LEGACY_ABORT_DB_PATH);
    abortDb.exec('PRAGMA foreign_keys = OFF;');
    abortDb.exec(SQLITE_SCHEMA_SQL);
    abortDb.exec('DROP TABLE employees;');
    abortDb.exec(`
      CREATE TABLE employees (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
        role TEXT NOT NULL,
        employee_code TEXT NOT NULL,
        unmapped_legacy_notes TEXT NOT NULL DEFAULT 'keep-me',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended', 'terminated')),
        hired_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(business_id, employee_code)
      );
    `);
    abortDb.close();

    process.env.HOSPITALITY_DB_PATH = LEGACY_ABORT_DB_PATH;
    await expect(getDb()).rejects.toThrow(/aborted safely/i);
    await closeDbForTest();

    process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
  });
});
