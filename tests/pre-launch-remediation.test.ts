import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `hos-prelaunch-remed-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'prelaunch-remediation-strong-secret-32c';
process.env.PAYMENT_ENCRYPTION_KEY = 'prelaunch-remediation-enc-secret-32c';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { hashPasswordAsync } from '@/lib/auth/crypto';
import {
  createUserSession,
  resolveSessionFromRawToken,
  SESSION_COOKIE_NAME,
} from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';

import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as registerCustomerRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as authMeRoute } from '@/app/api/auth/me/route';
import { GET as managerOverviewRoute } from '@/app/api/manager/overview/route';
import {
  GET as paymentSettingsGet,
  POST as paymentSettingsPost,
} from '@/app/api/manager/payments/settings/route';
import {
  GET as employeesGet,
  PATCH as employeesPatch,
  POST as employeesPost,
} from '@/app/api/manager/employees/route';
import {
  GET as maintenanceGet,
  POST as maintenancePost,
} from '@/app/api/manager/maintenance/route';
import {
  GET as staffReceptionGet,
  POST as staffReceptionPost,
} from '@/app/api/staff/reception/route';
import {
  GET as notifPrefsGet,
  PUT as notifPrefsPut,
} from '@/app/api/staff/notification-preferences/route';
import {
  GET as saEnterpriseGet,
  PATCH as saEnterprisePatch,
  POST as saEnterprisePost,
} from '@/app/api/super-admin/enterprise/route';
import { POST as saPaymentsPost } from '@/app/api/super-admin/payments/route';
import { GET as saVerificationGet } from '@/app/api/super-admin/verification/route';
import { POST as platformGovPost } from '@/app/api/root-control/governance/route';
import { GET as marketplaceGet } from '@/app/api/customer/marketplace/route';
import { POST as publicQrOrderPost } from '@/app/api/public/qr/order/route';
import { POST as publicQrVerifyPost } from '@/app/api/public/qr/order/verify/route';
import { POST as customerWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';

function makeReq(
  url: string,
  method: string,
  body?: unknown,
  cookieVal?: string,
  headers?: Record<string, string>
) {
  const h: Record<string, string> = { ...(headers || {}) };
  if (body !== undefined && !h['content-type']) {
    h['content-type'] = 'application/json';
  }
  if (cookieVal) {
    h.cookie = cookieVal.includes('=') ? cookieVal : `${SESSION_COOKIE_NAME}=${cookieVal}`;
  }
  return new NextRequest(url, {
    method,
    headers: h,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
}

function signPaystack(rawBody: string, secret: string): string {
  return crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
}

describe('Pre-Launch Remediation — Runtime Scoping, Archived Logins, Marketplace & Paystack Idempotency', () => {
  let superAdminCookie = '';
  let rootAdminCookie = '';
  let customerCookie = '';

  let hotelBizId = '';
  let hotelBranchId = '';
  let hotelRoomId = '';
  let hotelCeoCookie = '';
  let hotelCeoEmail = '';

  let restBizId = '';
  let restBranchId = '';
  let restDeptId = '';
  let restDishId = '';
  let restTableQr = '';
  let restCeoCookie = '';

  let unpublishedBizId = '';
  let unverifiedBizId = '';
  let extRiderCookie = '';

  const hotelPaystackSecret = 'sk_live_hotel_remed_secret_1234567890';
  const hotelPaystackPublic = 'pk_live_hotel_remed_public_1234567890';
  const restPaystackSecret = 'sk_live_rest_remed_secret_1234567890';
  const restPaystackPublic = 'pk_live_rest_remed_public_1234567890';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest('superadmin@gnvworldwide.com', 'GnvSuperAdmin2027!');
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Seed Root Admin with active TOTP MFA for platform governance tests
    const rootUserId = 'usr_root_remed';
    await db
      .prepare(
        `INSERT INTO users (id, email, full_name, password_hash, portal_type, platform_role, is_active, email_verified)
         VALUES (?, 'root.remed@gnvworldwide.com', 'Root Remediation', ?, 'platform_admin', 'root_admin', 1, 1)`
      )
      .run(rootUserId, await hashPasswordAsync('RootAdminPass2027!'));
    const rootRole = (await db
      .prepare(`SELECT id FROM platform_roles WHERE slug = 'root_admin' LIMIT 1`)
      .get()) as { id: string };
    await db
      .prepare(
        `INSERT INTO platform_staff_profiles (id, user_id, role_id, department, job_title, account_status, employment_status, mfa_enforced)
         VALUES ('pstf_root_remed', ?, ?, 'Executive Governance', 'Root Admin', 'active', 'active', 1)`
      )
      .run(rootUserId, rootRole.id);
    const rootLogin = await loginPlatformAdminWithMfaInTest('root.remed@gnvworldwide.com', 'RootAdminPass2027!');
    expect(rootLogin.status).toBe(200);
    rootAdminCookie = rootLogin.cookie;

    // Customer account
    const custRes = await registerCustomerRoute(
      makeReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Remediation Customer',
        email: 'cust.remed@test.com',
        password: 'Password123!',
      })
    );
    expect(custRes.status).toBe(201);
    customerCookie = custRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // 1. Verified + published Hotel business
    hotelCeoEmail = 'ceo.hotel.remed@test.com';
    const regHotel = await registerBusinessRoute(
      makeReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Savanna Crown Hotel',
        category: 'Hotels',
        address: '12 Marina Road',
        city: 'Lagos',
        ownerName: 'Chidi Hotel CEO',
        ownerEmail: hotelCeoEmail,
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'enterprise',
      })
    );
    expect(regHotel.status).toBe(201);
    const hotelJson = await regHotel.json();
    hotelBizId = hotelJson.business.id;

    // 2. Verified + published Restaurant-only business (no rooms)
    const regRest = await registerBusinessRoute(
      makeReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Lagos Pepper Kitchen',
        category: 'Restaurants',
        address: '45 Admiralty Way',
        city: 'Lagos',
        ownerName: 'Amaka Rest CEO',
        ownerEmail: 'ceo.rest.remed@test.com',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'enterprise',
      })
    );
    expect(regRest.status).toBe(201);
    const restJson = await regRest.json();
    restBizId = restJson.business.id;

    // Mark CEO emails verified so we obtain real login sessions via /api/auth/login
    await db
      .prepare(`UPDATE users SET email_verified = 1, email_verified_at = datetime('now') WHERE email IN (?, 'ceo.rest.remed@test.com')`)
      .run(hotelCeoEmail);
    const hLogin = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', { email: hotelCeoEmail, password: 'Password123!' })
    );
    expect(hLogin.status).toBe(200);
    hotelCeoCookie = hLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    const rLogin = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', { email: 'ceo.rest.remed@test.com', password: 'Password123!' })
    );
    expect(rLogin.status).toBe(200);
    restCeoCookie = rLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // 3. Unpublished active business + Unverified active business
    for (const cfg of [
      {
        name: 'Draft Unpublished Bistro',
        email: 'ceo.unpub.remed@test.com',
        assign: (id: string) => {
          unpublishedBizId = id;
        },
      },
      {
        name: 'Unverified Lounge',
        email: 'ceo.unverif.remed@test.com',
        assign: (id: string) => {
          unverifiedBizId = id;
        },
      },
    ]) {
      const r = await registerBusinessRoute(
        makeReq('http://localhost/api/businesses/register', 'POST', {
          businessName: cfg.name,
          category: 'Hotels',
          address: '1 Test Ave',
          city: 'Abuja',
          ownerName: 'Test Owner',
          ownerEmail: cfg.email,
          ownerPassword: 'Password123!',
          ownerDateOfBirth: '1988-05-14',
          planCode: 'enterprise',
        })
      );
      expect(r.status).toBe(201);
      cfg.assign((await r.json()).business.id);
    }

    // Activate subscriptions & set verification/published flags
    for (const bizId of [hotelBizId, restBizId, unpublishedBizId, unverifiedBizId]) {
      await db
        .prepare(
          `UPDATE subscriptions SET status = 'active', is_trial = 0, starts_at = datetime('now'), expires_at = datetime('now', '+365 days')
           WHERE business_id = ?`
        )
        .run(bizId);
      await db
        .prepare(`UPDATE licences SET status = 'active', expires_at = datetime('now', '+365 days') WHERE business_id = ?`)
        .run(bizId);
    }

    await db
      .prepare(`UPDATE businesses SET verification_status = 'verified', is_marketplace_published = 1 WHERE id IN (?, ?)`)
      .run(hotelBizId, restBizId);
    await db
      .prepare(`UPDATE businesses SET verification_status = 'verified', is_marketplace_published = 0 WHERE id = ?`)
      .run(unpublishedBizId);
    await db
      .prepare(`UPDATE businesses SET verification_status = 'pending', is_marketplace_published = 1 WHERE id = ?`)
      .run(unverifiedBizId);

    // Seed hotel room + restaurant dish/QR table + items on unpublished/unverified businesses
    const hBranch = (await db.prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`).get(hotelBizId)) as { id: string };
    hotelBranchId = hBranch.id;
    const hCatId = newId('rcat');
    await db
      .prepare(`INSERT INTO room_categories (id, business_id, branch_id, name, base_price) VALUES (?, ?, ?, 'Executive', 60000)`)
      .run(hCatId, hotelBizId, hotelBranchId);
    hotelRoomId = newId('room');
    await db
      .prepare(`INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status, is_active) VALUES (?, ?, ?, ?, '201', 60000, 'available', 1)`)
      .run(hotelRoomId, hotelBizId, hotelBranchId, hCatId);

    const rBranch = (await db.prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`).get(restBizId)) as { id: string };
    restBranchId = rBranch.id;
    const rDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? ORDER BY created_at ASC LIMIT 1`)
      .get(restBizId)) as { id: string };
    restDeptId = rDept.id;
    restDishId = newId('prod');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, purchase_price, selling_price, current_qty, is_available, is_active)
         VALUES (?, ?, ?, ?, 'Pepper Soup', 'PEP-001', 'prepared_food', 2000, 7500, 50, 1, 1)`
      )
      .run(restDishId, restBizId, restBranchId, restDeptId);
    restTableQr = 'qr_rest_remed_t01';
    await db
      .prepare(`INSERT INTO tables (id, business_id, branch_id, table_number, status, qr_token) VALUES (?, ?, ?, 'T-01', 'available', ?)`)
      .run(newId('tbl'), restBizId, restBranchId, restTableQr);

    // Unpublished hotel room & unverified dish (must NEVER appear in marketplace)
    const uBranch = (await db.prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`).get(unpublishedBizId)) as { id: string };
    const uCat = newId('rcat');
    await db
      .prepare(`INSERT INTO room_categories (id, business_id, branch_id, name, base_price) VALUES (?, ?, ?, 'Hidden Suite', 30000)`)
      .run(uCat, unpublishedBizId, uBranch.id);
    await db
      .prepare(`INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status, is_active) VALUES (?, ?, ?, ?, 'H-1', 30000, 'available', 1)`)
      .run(newId('room'), unpublishedBizId, uBranch.id, uCat);

    const uvBranch = (await db.prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`).get(unverifiedBizId)) as { id: string };
    const uvDept = (await db.prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`).get(unverifiedBizId)) as { id: string };
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, purchase_price, selling_price, current_qty, is_available, is_active)
         VALUES (?, ?, ?, ?, 'Unverified Cocktail', 'UNV-1', 'beverage', 500, 2500, 10, 1, 1)`
      )
      .run(newId('prod'), unverifiedBizId, uvBranch.id, uvDept.id);

    // External pool rider for notification preferences check
    const extUserId = newId('usr');
    const extRiderId = newId('rdr');
    await db
      .prepare(
        `INSERT INTO users (id, email, full_name, password_hash, portal_type, is_active, email_verified)
         VALUES (?, 'ext.rider.remed@test.com', 'External Rider', ?, 'staff', 1, 1)`
      )
      .run(extUserId, await hashPasswordAsync('Password123!'));
    await db
      .prepare(
        `INSERT INTO riders (id, rider_ref, user_id, rider_type, business_id, branch_id, full_name, phone, email, vehicle_type, account_status, availability_status)
         VALUES (?, ?, ?, 'external_pool', NULL, NULL, 'External Rider', '+2348099990001', 'ext.rider.remed@test.com', 'motorcycle', 'active', 'available')`
      )
      .run(extRiderId, `RDR-EXT-${Date.now()}`, extUserId);
    const extSess = await createUserSession({
      userId: extUserId,
      businessId: null,
      branchId: null,
      portalType: 'staff',
    });
    extRiderCookie = extSess.signedCookie;

    // Seed BOTH production archived test businesses under their exact IDs
    for (const arch of [
      { id: 'biz_14f229437b414bbf', name: 'GNV WORLDWIDE LIMITED', slug: 'gnv-worldwide-limited', ceoEmail: 'ceo.limited@gnvtest.ng' },
      { id: 'biz_e0e51d73e236434c', name: 'GNV WORLDWIDE HOTEL', slug: 'gnv-worldwide-hotel', ceoEmail: 'ceo.hotel@gnvtest.ng' },
    ]) {
      const ownerId = newId('usr');
      const brId = newId('br');
      const empId = newId('emp');
      const pwHash = await hashPasswordAsync('ArchivedPass2027!');
      await db
        .prepare(
          `INSERT INTO users (id, email, full_name, password_hash, portal_type, is_active, email_verified)
           VALUES (?, ?, ?, ?, 'ceo', 1, 1)`
        )
        .run(ownerId, arch.ceoEmail, `${arch.name} Owner`, pwHash);
      await db
        .prepare(
          `INSERT INTO businesses (id, slug, name, category, owner_user_id, status, is_marketplace_published, verification_status)
           VALUES (?, ?, ?, 'Hotels', ?, 'archived', 0, 'verified')`
        )
        .run(arch.id, arch.slug, arch.name, ownerId);
      await db
        .prepare(
          `INSERT INTO business_profiles (business_id, phone, email) VALUES (?, '+2348000000000', ?)`
        )
        .run(arch.id, arch.ceoEmail);
      await db
        .prepare(
          `INSERT INTO branches (id, business_id, name, code, address, city, state, country, is_primary, is_active, status)
           VALUES (?, ?, 'Main Branch', 'MAIN', '1 Archived Rd', 'Lagos', 'Lagos', 'Nigeria', 1, 1, 'active')`
        )
        .run(brId, arch.id);
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, role, employee_code, permissions_json, status)
           VALUES (?, ?, ?, ?, 'ceo', ?, '[]', 'active')`
        )
        .run(empId, ownerId, arch.id, brId, `CEO-${arch.id.slice(-4)}`);

      // Operational staff member inside the archived business
      const staffId = newId('usr');
      const staffEmail = `staff.${arch.id.slice(-6)}@gnvtest.ng`;
      await db
        .prepare(
          `INSERT INTO users (id, email, full_name, password_hash, portal_type, is_active, email_verified)
           VALUES (?, ?, ?, ?, 'staff', 1, 1)`
        )
        .run(staffId, staffEmail, `${arch.name} Staff`, pwHash);
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, role, employee_code, permissions_json, status)
           VALUES (?, ?, ?, ?, 'cashier', ?, '["pos_operate"]', 'active')`
        )
        .run(newId('emp'), staffId, arch.id, brId, `STF-${arch.id.slice(-4)}`);
    }
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1. Rejects logins and revokes existing sessions for both archived businesses (biz_14f229437b414bbf & biz_e0e51d73e236434c) while preserving records', async () => {
    const db = await getDb();

    for (const target of [
      { id: 'biz_14f229437b414bbf', ceoEmail: 'ceo.limited@gnvtest.ng', staffEmail: 'staff.414bbf@gnvtest.ng' },
      { id: 'biz_e0e51d73e236434c', ceoEmail: 'ceo.hotel@gnvtest.ng', staffEmail: 'staff.36434c@gnvtest.ng' },
    ]) {
      for (const email of [target.ceoEmail, target.staffEmail]) {
        const loginRes = await loginRoute(
          makeReq('http://localhost/api/auth/login', 'POST', {
            email,
            password: 'ArchivedPass2027!',
          })
        );
        expect(loginRes.status).toBe(403);
        const loginBody = await loginRes.json();
        expect(loginBody.code).toBe('BUSINESS_ARCHIVED');

        // Simulate a legacy/pre-existing active session minted before archival
        const userRow = (await db.prepare(`SELECT id, portal_type FROM users WHERE email = ?`).get(email)) as {
          id: string;
          portal_type: 'ceo' | 'staff';
        };
        const legacySess = await createUserSession({
          userId: userRow.id,
          businessId: target.id,
          portalType: userRow.portal_type,
        });

        const resolved = await resolveSessionFromRawToken(legacySess.rawToken);
        expect(resolved).toBeNull();

        const meRes = await authMeRoute(
          makeReq('http://localhost/api/auth/me', 'GET', undefined, legacySess.signedCookie)
        );
        expect(meRes.status).toBe(200);
        expect((await meRes.json()).user).toBeNull();

        const mgrRes = await managerOverviewRoute(
          makeReq('http://localhost/api/manager/overview', 'GET', undefined, legacySess.signedCookie)
        );
        expect(mgrRes.status).toBe(401);
      }

      // Confirm archived business and owner record remain completely preserved
      const bizRow = (await db
        .prepare(`SELECT id, status, is_marketplace_published, owner_user_id FROM businesses WHERE id = ?`)
        .get(target.id)) as { id: string; status: string; is_marketplace_published: number; owner_user_id: string };
      expect(bizRow.status).toBe('archived');
      expect(Number(bizRow.is_marketplace_published)).toBe(0);
      expect(bizRow.owner_user_id).toBeTruthy();
    }

    // Platform Admin & Customers remain unaffected
    const saMe = await authMeRoute(makeReq('http://localhost/api/auth/me', 'GET', undefined, superAdminCookie));
    expect(saMe.status).toBe(200);
    const custMe = await authMeRoute(makeReq('http://localhost/api/auth/me', 'GET', undefined, customerCookie));
    expect(custMe.status).toBe(200);
  });

  it('2. Enforces disable_staff_login server-side on login and active session revocation without losing data when lifted', async () => {
    // CEO starts logged in on Hotel business
    const beforeMe = await authMeRoute(makeReq('http://localhost/api/auth/me', 'GET', undefined, hotelCeoCookie));
    expect(beforeMe.status).toBe(200);
    expect((await beforeMe.json()).user?.userId).toBeTruthy();

    // Governance enables disableStaffLogin = true
    const restrRes = await platformGovPost(
      makeReq(
        'http://localhost/api/root-control/governance',
        'POST',
        {
          action: 'restrict_business',
          businessId: hotelBizId,
          restrictionState: 'module_restricted',
          reason: 'Security review hold',
          disableStaffLogin: true,
        },
        rootAdminCookie
      )
    );
    expect(restrRes.status).toBe(200);

    // Pre-existing CEO session is immediately blocked on /api/auth/me (user: null) and portal routes (401)
    const blockedMe = await authMeRoute(makeReq('http://localhost/api/auth/me', 'GET', undefined, hotelCeoCookie));
    expect(blockedMe.status).toBe(200);
    expect((await blockedMe.json()).user).toBeNull();
    const blockedMgr = await managerOverviewRoute(
      makeReq('http://localhost/api/manager/overview', 'GET', undefined, hotelCeoCookie)
    );
    expect(blockedMgr.status).toBe(401);

    // Fresh login is also blocked with STAFF_LOGIN_DISABLED
    const loginBlocked = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: hotelCeoEmail,
        password: 'Password123!',
      })
    );
    expect(loginBlocked.status).toBe(403);
    expect((await loginBlocked.json()).code).toBe('STAFF_LOGIN_DISABLED');

    // Lift restriction and verify fresh login works cleanly again
    const liftRes = await platformGovPost(
      makeReq(
        'http://localhost/api/root-control/governance',
        'POST',
        {
          action: 'lift_restriction',
          businessId: hotelBizId,
          reason: 'Review cleared',
        },
        rootAdminCookie
      )
    );
    expect(liftRes.status).toBe(200);

    const loginRestored = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: hotelCeoEmail,
        password: 'Password123!',
      })
    );
    expect(loginRestored.status).toBe(200);
    hotelCeoCookie = loginRestored.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  it('3. Filters /api/customer/marketplace strictly to active + published + verified businesses, rooms, and items', async () => {
    const res = await marketplaceGet(makeReq('http://localhost/api/customer/marketplace', 'GET'));
    expect(res.status).toBe(200);
    const body = await res.json();

    const bizIds = (body.businesses as Array<{ id: string }>).map((b) => b.id);
    expect(bizIds).toContain(hotelBizId);
    expect(bizIds).toContain(restBizId);
    expect(bizIds).not.toContain(unpublishedBizId);
    expect(bizIds).not.toContain(unverifiedBizId);
    expect(bizIds).not.toContain('biz_14f229437b414bbf');
    expect(bizIds).not.toContain('biz_e0e51d73e236434c');

    const roomBizIds = (body.availableRooms as Array<{ businessId: string }>).map((r) => r.businessId);
    expect(roomBizIds).toContain(hotelBizId);
    expect(roomBizIds).not.toContain(unpublishedBizId);
    expect(roomBizIds).not.toContain(unverifiedBizId);

    const drinkNames = (body.allDrinks as Array<{ name: string }>).map((d) => d.name);
    expect(drinkNames).not.toContain('Unverified Cocktail');
  });

  it('4. Exercises all 8 hardened routes (manager/staff/super-admin) cleanly', async () => {
    // manager/payments/settings: GET + add + edit + set_default + verify + deactivate bank account + save_gateway
    const psGet1 = await paymentSettingsGet(
      makeReq('http://localhost/api/manager/payments/settings', 'GET', undefined, hotelCeoCookie)
    );
    expect(psGet1.status).toBe(200);

    const addBank = await paymentSettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'add_bank_account',
          bankName: 'GTBank',
          accountName: 'Savanna Crown Ltd',
          accountNumber: '0123456789',
          branchId: hotelBranchId,
        },
        hotelCeoCookie
      )
    );
    expect(addBank.status).toBe(201);
    const bankId = (await addBank.json()).id;

    const editBank = await paymentSettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'edit_bank_account',
          id: bankId,
          accountName: 'Savanna Crown Hotel Ops',
          branchId: hotelBranchId,
        },
        hotelCeoCookie
      )
    );
    expect(editBank.status).toBe(200);

    const defBank = await paymentSettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'set_default_bank_account', id: bankId },
        hotelCeoCookie
      )
    );
    expect(defBank.status).toBe(200);

    const verBank = await paymentSettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'verify_bank_account', id: bankId },
        hotelCeoCookie
      )
    );
    expect(verBank.status).toBe(200);

    const deactBank = await paymentSettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'deactivate_bank_account', id: bankId },
        hotelCeoCookie
      )
    );
    expect(deactBank.status).toBe(200);

    // manager/employees: POST, GET, PATCH
    const empCreate = await employeesPost(
      makeReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Front Desk Staff',
          email: 'frontdesk.remed@test.com',
          password: 'TempPassword123!',
          role: 'receptionist',
          branchId: hotelBranchId,
        },
        hotelCeoCookie
      )
    );
    expect(empCreate.status).toBe(201);
    const empId = (await empCreate.json()).id;

    const empList = await employeesGet(
      makeReq('http://localhost/api/manager/employees', 'GET', undefined, hotelCeoCookie)
    );
    expect(empList.status).toBe(200);
    expect(((await empList.json()).employees as Array<{ id: string }>).some((e) => e.id === empId)).toBe(true);

    const empEdit = await employeesPatch(
      makeReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        {
          id: empId,
          fullName: 'Senior Receptionist',
          branchId: hotelBranchId,
        },
        hotelCeoCookie
      )
    );
    expect(empEdit.status).toBe(200);

    // Create operational Branch Manager for maintenance & reception execution (CEO retains executive GET monitoring & approvals)
    const db = await getDb();
    const mgrCreate = await employeesPost(
      makeReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Hotel Ops Manager',
          email: 'mgr.remed@test.com',
          password: 'TempPassword123!',
          role: 'manager',
          branchId: hotelBranchId,
        },
        hotelCeoCookie
      )
    );
    expect(mgrCreate.status).toBe(201);
    const mgrUid = ((await mgrCreate.json()) as { userId: string }).userId;
    await db.prepare(`UPDATE users SET must_change_password = 0, email_verified = 1 WHERE id = ?`).run(mgrUid);
    const mgrLoginRes = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'mgr.remed@test.com',
        password: 'TempPassword123!',
      })
    );
    const hotelMgrCookie = mgrLoginRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // manager/maintenance: POST & GET (equipment asset so hotelRoomId remains available for reception check)
    const mntPost = await maintenancePost(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'POST',
        {
          action: 'create',
          branchId: hotelBranchId,
          assetType: 'equipment',
          equipmentName: 'Lobby Chiller Unit',
          title: 'AC Thermostat Repair',
          description: 'Lobby chiller cooling thermostat replacement needed.',
          urgency: 'high',
          estimatedCost: 25000,
        },
        hotelMgrCookie
      )
    );
    expect(mntPost.status).toBe(201);
    const mntGet = await maintenanceGet(
      makeReq('http://localhost/api/manager/maintenance', 'GET', undefined, hotelCeoCookie)
    );
    expect(mntGet.status).toBe(200);

    const recGet = await staffReceptionGet(
      makeReq('http://localhost/api/staff/reception', 'GET', undefined, hotelMgrCookie)
    );
    expect(recGet.status).toBe(200);
    const recPost = await staffReceptionPost(
      makeReq(
        'http://localhost/api/staff/reception',
        'POST',
        {
          roomId: hotelRoomId,
          guestName: 'Ngozi Walkin',
          guestPhone: '+2348011112222',
          checkInDate: '2027-02-01',
          checkOutDate: '2027-02-03',
          paymentMethod: 'cash',
          depositAmount: 60000,
        },
        hotelMgrCookie
      )
    );
    expect(recPost.status).toBe(201);

    // staff/notification-preferences: both tenant CEO and external pool rider
    const npPutTenant = await notifPrefsPut(
      makeReq(
        'http://localhost/api/staff/notification-preferences',
        'PUT',
        { soundEnabled: false, emailEnabled: true },
        hotelCeoCookie
      )
    );
    expect(npPutTenant.status).toBe(200);
    const npGetRider = await notifPrefsGet(
      makeReq('http://localhost/api/staff/notification-preferences', 'GET', undefined, extRiderCookie)
    );
    expect(npGetRider.status).toBe(200);
    const npPutRider = await notifPrefsPut(
      makeReq(
        'http://localhost/api/staff/notification-preferences',
        'PUT',
        { pushEnabled: true, mutedCategories: ['marketing'] },
        extRiderCookie
      )
    );
    expect(npPutRider.status).toBe(200);
    expect((await npPutRider.json()).preferences.pushEnabled).toBe(true);

    // super-admin/enterprise: GET, POST, PATCH
    const saEntPost = await saEnterprisePost(
      makeReq(
        'http://localhost/api/super-admin/enterprise',
        'POST',
        { kind: 'announcement', title: 'Maintenance Window', message: 'Scheduled tonight at 02:00 UTC.' },
        superAdminCookie
      )
    );
    expect(saEntPost.status).toBe(201);
    const saEntGet = await saEnterpriseGet(
      makeReq('http://localhost/api/super-admin/enterprise', 'GET', undefined, superAdminCookie)
    );
    expect(saEntGet.status).toBe(200);
    expect(((await saEntGet.json()).announcements as Array<{ title: string }>).some((a) => a.title === 'Maintenance Window')).toBe(
      true
    );
    const saEntPatch = await saEnterprisePatch(
      makeReq(
        'http://localhost/api/super-admin/enterprise',
        'PATCH',
        {
          kind: 'business_verification',
          businessId: hotelBizId,
          verificationStatus: 'verified',
          isMarketplacePublished: true,
        },
        superAdminCookie
      )
    );
    expect(saEntPatch.status).toBe(200);

    // super-admin/payments & super-admin/verification
    const saPay = await saPaymentsPost(
      makeReq(
        'http://localhost/api/super-admin/payments',
        'POST',
        { action: 'update_platform_bank', bankName: 'Zenith Bank', accountName: 'GNV Worldwide Ltd', accountNumber: '1012345678' },
        superAdminCookie
      )
    );
    expect(saPay.status).toBe(200);
    const saVer = await saVerificationGet(
      makeReq(`http://localhost/api/super-admin/verification?businessId=${hotelBizId}`, 'GET', undefined, superAdminCookie)
    );
    expect(saVer.status).toBe(200);
  });

  it('5. Deduplicates Paystack QR verification and webhook in both execution orders on restaurant-only workflow', async () => {
    const db = await getDb();

    // Configure restaurant-specific Paystack credentials (tenant isolated)
    vi.stubEnv('ENABLE_GATEWAY_FETCH_IN_TESTS', 'true');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Save restaurant Paystack credentials via manager/payments/settings
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: true, data: { business_name: 'Lagos Pepper Kitchen', id: 777 } }), {
        status: 200,
      })
    );
    const saveGw = await paymentSettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'save_gateway',
          provider: 'paystack',
          mode: 'live',
          publicKey: restPaystackPublic,
          secretKey: restPaystackSecret,
          isEnabled: true,
        },
        restCeoCookie
      )
    );
    expect(saveGw.status).toBe(200);

    // Scenario A: QR verify executes first -> duplicate QR verify -> subsequent Paystack webhook
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: true,
          data: { authorization_url: 'https://checkout.paystack.com/qr-a', reference: 'QR-INIT-A' },
        }),
        { status: 200 }
      )
    );
    const qrOrdA = await publicQrOrderPost(
      makeReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: restTableQr,
        guestName: 'Diner A',
        paymentMethod: 'paystack',
        payNow: true,
        items: [{ productId: restDishId, quantity: 1 }],
      })
    );
    expect(qrOrdA.status).toBe(201);
    const ordAJson = await qrOrdA.json();
    const refA = String(ordAJson.paymentGateway.reference);
    const expectedKoboA = Math.round(Number(ordAJson.totalAmount) * 100);

    // First QR callback verify
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: true,
          data: {
            status: 'success',
            amount: expectedKoboA,
            currency: 'NGN',
            reference: refA,
            metadata: { scope: 'business_customer', businessId: restBizId, orderId: ordAJson.orderId },
          },
        }),
        { status: 200 }
      )
    );
    const qrVer1 = await publicQrVerifyPost(
      makeReq('http://localhost/api/public/qr/order/verify', 'POST', {
        qrToken: restTableQr,
        orderId: ordAJson.orderId,
        gatewayRef: refA,
      })
    );
    expect(qrVer1.status).toBe(200);
    const ver1Json = await qrVer1.json();
    expect(ver1Json.verified).toBe(true);
    expect(ver1Json.deduplicated).toBeFalsy();

    // Duplicate QR callback verify
    const qrVerDup = await publicQrVerifyPost(
      makeReq('http://localhost/api/public/qr/order/verify', 'POST', {
        qrToken: restTableQr,
        orderId: ordAJson.orderId,
        gatewayRef: refA,
      })
    );
    expect(qrVerDup.status).toBe(200);
    expect((await qrVerDup.json()).deduplicated).toBe(true);

    // Webhook arrives afterwards with same reference -> must deduplicate via aligned keys
    const ordRowA = (await db.prepare(`SELECT folio_id FROM orders WHERE id = ?`).get(ordAJson.orderId)) as {
      folio_id: string;
    };
    const whBodyA = JSON.stringify({
      event: 'charge.success',
      data: {
        reference: refA,
        amount: expectedKoboA,
        currency: 'NGN',
        metadata: {
          scope: 'business_customer',
          businessId: restBizId,
          orderId: ordAJson.orderId,
          folioId: ordRowA.folio_id,
        },
      },
    });
    const whResA = await customerWebhookPost(
      makeReq('http://localhost/api/webhooks/payments/paystack', 'POST', whBodyA, undefined, {
        'x-paystack-signature': signPaystack(whBodyA, restPaystackSecret),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(whResA.status).toBe(200);
    expect((await whResA.json()).deduplicated).toBe(true);

    const payCountA = (await db
      .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS sum_amt FROM payments WHERE business_id = ? AND order_id = ?`)
      .get(restBizId, ordAJson.orderId)) as { cnt: number; sum_amt: number };
    expect(Number(payCountA.cnt)).toBe(1);
    expect(payCountA.sum_amt).toBeCloseTo(Number(ordAJson.totalAmount), 2);

    // Scenario B: Webhook executes first -> subsequent QR callback verify must deduplicate
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: true,
          data: { authorization_url: 'https://checkout.paystack.com/qr-b', reference: 'QR-INIT-B' },
        }),
        { status: 200 }
      )
    );
    const qrOrdB = await publicQrOrderPost(
      makeReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: restTableQr,
        guestName: 'Diner B',
        paymentMethod: 'paystack',
        payNow: true,
        items: [{ productId: restDishId, quantity: 2 }],
      })
    );
    expect(qrOrdB.status).toBe(201);
    const ordBJson = await qrOrdB.json();
    const refB = String(ordBJson.paymentGateway.reference);
    const expectedKoboB = Math.round(Number(ordBJson.totalAmount) * 100);
    const ordRowB = (await db.prepare(`SELECT folio_id FROM orders WHERE id = ?`).get(ordBJson.orderId)) as {
      folio_id: string;
    };

    const whBodyB = JSON.stringify({
      event: 'charge.success',
      data: {
        reference: refB,
        amount: expectedKoboB,
        currency: 'NGN',
        metadata: {
          scope: 'business_customer',
          businessId: restBizId,
          orderId: ordBJson.orderId,
          folioId: ordRowB.folio_id,
        },
      },
    });
    const whResB = await customerWebhookPost(
      makeReq('http://localhost/api/webhooks/payments/paystack', 'POST', whBodyB, undefined, {
        'x-paystack-signature': signPaystack(whBodyB, restPaystackSecret),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(whResB.status).toBe(200);
    expect((await whResB.json()).deduplicated).toBeFalsy();

    // Delayed QR callback arrives after webhook
    const qrVerB = await publicQrVerifyPost(
      makeReq('http://localhost/api/public/qr/order/verify', 'POST', {
        qrToken: restTableQr,
        orderId: ordBJson.orderId,
        gatewayRef: refB,
      })
    );
    expect(qrVerB.status).toBe(200);
    expect((await qrVerB.json()).deduplicated).toBe(true);

    const payCountB = (await db
      .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS sum_amt FROM payments WHERE business_id = ? AND order_id = ?`)
      .get(restBizId, ordBJson.orderId)) as { cnt: number; sum_amt: number };
    expect(Number(payCountB.cnt)).toBe(1);
    expect(payCountB.sum_amt).toBeCloseTo(Number(ordBJson.totalAmount), 2);
  });
});
