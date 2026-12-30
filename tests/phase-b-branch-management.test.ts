import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase-b-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { listSubscriptionPlans } from '@/lib/saas/plans';
import { getBusinessSubscriptionSummary } from '@/lib/saas/subscriptions';
import { setRiderAvailability } from '@/lib/domain/delivery';
import { subscribeBusinessEvents } from '@/lib/events/bus';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { GET as listBranchesRoute, POST as createBranchRoute, PATCH as patchBranchRoute } from '@/app/api/manager/branches/route';
import { GET as getBranchDetailRoute, PATCH as patchBranchDetailRoute, DELETE as deleteBranchRoute } from '@/app/api/manager/branches/[id]/route';
import { GET as listEmployeesRoute, POST as createEmployeeRoute, PATCH as patchEmployeeRoute } from '@/app/api/manager/employees/route';
import { GET as getOverviewRoute } from '@/app/api/manager/overview/route';
import { POST as createProductRoute } from '@/app/api/manager/products/route';
import { GET as listRidersRoute, POST as createRiderRoute, PATCH as patchRiderRoute } from '@/app/api/manager/delivery/riders/route';
import { POST as staffOrderRoute } from '@/app/api/staff/orders/route';
import { GET as staffShiftRoute } from '@/app/api/staff/shift/route';
import { POST as receptionRoute } from '@/app/api/staff/reception/route';
import { POST as reservationActionRoute } from '@/app/api/staff/reception/reservations/[id]/action/route';
import { GET as staffCashierGetRoute, POST as staffCashierPostRoute } from '@/app/api/staff/cashier/route';
import { GET as accountantDashboardRoute } from '@/app/api/accountant/dashboard/route';
import { GET as accountantStreamRoute } from '@/app/api/accountant/stream/route';
import { GET as staffOrdersStreamRoute } from '@/app/api/staff/orders/stream/route';
import { GET as realtimeTokenRoute } from '@/app/api/realtime/token/route';
import { GET as publicBusinessRoute } from '@/app/api/public/businesses/[slug]/route';
import { GET as publicQrRoute } from '@/app/api/public/qr/[token]/route';
import { POST as publicQrOrderRoute } from '@/app/api/public/qr/order/route';
import { GET as saOverviewRoute } from '@/app/api/super-admin/overview/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Phase B: Complete Branch Management System, Quotas, Lifecycle & Isolation', () => {
  let bizId = '';
  let bizSlug = '';
  let primaryBranchId = '';
  let primaryDeptId = '';
  let ceoCookie = '';
  let foreignCeoCookie = '';
  let foreignBranchId = '';
  let superAdminCookie = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Register main Enterprise test business (max_branches = 5, max_staff = 30)
    const regRes = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Royal Palm Hospitality',
        category: 'Hotels',
        address: '10 Bourdillon Road',
        city: 'Lagos',
        ownerName: 'Adaeze Nwosu',
        ownerEmail: 'adaeze@royalpalm.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'enterprise',
        startMode: 'pay_now',
      })
    );
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    bizId = regJson.business.id;
    bizSlug = regJson.business.slug;
    primaryBranchId = regJson.business.primaryBranchId;

    await db.prepare(`UPDATE subscriptions SET status = 'active' WHERE business_id = ?`).run(bizId);

    const deptRow = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? LIMIT 1`)
      .get(bizId, primaryBranchId)) as { id: string } | undefined;
    expect(deptRow?.id).toBeTruthy();
    primaryDeptId = String(deptRow?.id);

    const ceoLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'adaeze@royalpalm.test',
        password: 'Password123!',
      })
    );
    expect(ceoLogin.status).toBe(200);
    ceoCookie = ceoLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Foreign business for cross-tenant branch isolation checks
    const foreignRes = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Oceanic Suites',
        category: 'Hotels',
        address: '5 Marina Way',
        city: 'Lagos',
        ownerName: 'Kemi Balogun',
        ownerEmail: 'kemi@oceanicsuites.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'essential',
        startMode: 'pay_now',
      })
    );
    expect(foreignRes.status).toBe(201);
    const foreignJson = await foreignRes.json();
    foreignBranchId = foreignJson.business.primaryBranchId;
    await db.prepare(`UPDATE subscriptions SET status = 'active' WHERE business_id = ?`).run(foreignJson.business.id);
    const fLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'kemi@oceanicsuites.test',
        password: 'Password123!',
      })
    );
    foreignCeoCookie = fLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore cleanup errors
    }
  });

  it('preserves canonical plan branch limits (essential:1, professional:1, enterprise:5, custom_enterprise:20)', async () => {
    const db = await getDb();
    const plans = await listSubscriptionPlans(db, { includeInactive: true });
    const byCode = Object.fromEntries(plans.map((p) => [p.code, p.maxBranches]));
    expect(byCode.essential).toBe(1);
    expect(byCode.professional).toBe(1);
    expect(byCode.enterprise).toBe(5);
    expect(byCode.custom_enterprise).toBe(20);
  });

  it('supports complete branch create, duplicate code rejection, edit, detail inspection & audit trail', async () => {
    const createRes = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        {
          name: 'Ikoyi Annex',
          code: 'RP-IKY',
          address: '45 Glover Road',
          city: 'Lagos',
          state: 'Lagos',
          country: 'Nigeria',
          phone: '+2348011112222',
          email: 'ikoyi@royalpalm.test',
          description: 'Executive annex in Ikoyi',
          operatingHours: 'Mon-Sun 06:30 - 23:30',
          closingTime: '23:30',
          settings: {
            allowCustomerOrders: true,
            allowReservations: true,
            allowDelivery: true,
            notes: 'VIP lounge attached',
          },
        },
        ceoCookie
      )
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.status).toBe('active');
    expect(created.code).toBe('RP-IKY');

    // Duplicate branch code in same business -> 409
    const dupRes = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        {
          name: 'Ikoyi Duplicate',
          code: 'RP-IKY',
          address: '46 Glover Road',
          city: 'Lagos',
          country: 'Nigeria',
        },
        ceoCookie
      )
    );
    expect(dupRes.status).toBe(409);
    expect((await dupRes.json()).code).toBe('DUPLICATE_BRANCH_CODE');

    // Edit branch details
    const editRes = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${created.id}`,
        'PATCH',
        {
          action: 'edit',
          name: 'Ikoyi Flagship Annex',
          operatingHours: '24/7 Open',
          settings: { allowDelivery: false },
        },
        ceoCookie
      ),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(editRes.status).toBe(200);

    const detailRes = await getBranchDetailRoute(
      makeJsonReq(`http://localhost/api/manager/branches/${created.id}`, 'GET', undefined, ceoCookie),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(detailRes.status).toBe(200);
    const detail = await detailRes.json();
    expect(detail.branch.name).toBe('Ikoyi Flagship Annex');
    expect(detail.branch.settings.allowDelivery).toBe(false);
    expect(detail.branch.settings.allowCustomerOrders).toBe(true);
    expect(detail.auditHistory.some((a: { action: string }) => a.action === 'branch_updated')).toBe(true);
    // Clean up later in delete test once empty -> save ID in list
  });

  it('allows safe permanent deletion ONLY when zero dependencies exist, and blocks deletion when historical records exist', async () => {
    const db = await getDb();
    // Create a brand new clean branch with zero orders/audit references -> wait: createBranchForBusiness writes branch_created audit row!
    // Verify that `inspectBranchDeletionBlockers` includes audit_logs, and creating a purely empty test branch row vs branch with audit logs:
    const emptyBranchRes = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        {
          name: 'Ephemeral Mistake Branch',
          code: 'RP-TMP1',
          address: '1 Temp Street',
          city: 'Abuja',
          country: 'Nigeria',
        },
        ceoCookie
      )
    );
    expect(emptyBranchRes.status).toBe(201);
    const emptyBr = await emptyBranchRes.json();

    // Even immediately after creation via API, `audit_logs` has `branch_created` referencing `emptyBr.id`, so permanent delete MUST block to protect audit immutability!
    const blockedByAuditRes = await deleteBranchRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${emptyBr.id}`,
        'DELETE',
        { reason: 'Testing audit blocker' },
        ceoCookie
      ),
      { params: Promise.resolve({ id: emptyBr.id }) }
    );
    expect(blockedByAuditRes.status).toBe(409);
    const blockedJson = await blockedByAuditRes.json();
    expect(blockedJson.code).toBe('BRANCH_DELETE_BLOCKED');
    expect(blockedJson.recommendation).toBe('archive');
    expect(blockedJson.blockers.some((b: { table: string }) => b.table === 'audit_logs')).toBe(true);

    // Seed a branch with genuinely ZERO dependent records (no audit logs or operational rows) and confirm clean delete writes audit entry with branch_id = NULL
    const cleanBranchId = newId('br');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, status, is_active, is_primary)
         VALUES (?, ?, 'Zero Dep Branch', 'RP-ZERO', '99 Clean Rd', 'Abuja', 'FCT', 'Nigeria', 'active', 1, 0)`
      )
      .run(cleanBranchId, bizId);

    const deleteCleanRes = await deleteBranchRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${cleanBranchId}`,
        'DELETE',
        { reason: 'Created in error with zero usage' },
        ceoCookie
      ),
      { params: Promise.resolve({ id: cleanBranchId }) }
    );
    expect(deleteCleanRes.status).toBe(200);
    expect((await deleteCleanRes.json()).deleted).toBe(true);

    const gone = await db.prepare(`SELECT id FROM branches WHERE id = ?`).get(cleanBranchId);
    expect(gone).toBeUndefined();
    const delAudit = (await db
      .prepare(`SELECT branch_id, action, entity_id FROM audit_logs WHERE business_id = ? AND entity_id = ? AND action = 'branch_permanently_deleted'`)
      .get(bizId, cleanBranchId)) as { branch_id: string | null; action: string; entity_id: string } | undefined;
    expect(delAudit).toBeTruthy();
    expect(delAudit?.branch_id).toBeNull();
  });

  it('temporarily closing a branch stops new orders, bookings, shifts, cashier drawers & QR, while preserving existing bookings & check-out', async () => {
    const db = await getDb();

    // Pick our Ikoyi Annex branch created earlier
    const listRes = await listBranchesRoute(
      makeJsonReq('http://localhost/api/manager/branches', 'GET', undefined, ceoCookie)
    );
    const listJson = await listBranchesRoute(
      makeJsonReq('http://localhost/api/manager/branches', 'GET', undefined, ceoCookie)
    );
    const ikoyi = (await listJson.json()).branches.find((b: { code: string }) => b.code === 'RP-IKY');
    expect(ikoyi).toBeTruthy();
    const ikoyiId = String(ikoyi.id);

    // Create a department, product, table QR, room category, room & checked-in reservation in Ikoyi branch BEFORE closing it
    const deptId = newId('dept');
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Ikoyi Kitchen', 'kitchen')`)
      .run(deptId, bizId, ikoyiId);

    // Ensure a General Manager exists for operational setup writes (CEO is monitoring-only)
    const existingGm = (await db
      .prepare(`SELECT id FROM users WHERE email = 'gm.ops@royalpalm.test' LIMIT 1`)
      .get()) as { id: string } | undefined;
    if (!existingGm) {
      const gmUid = newId('usr');
      await db
        .prepare(`INSERT INTO users (id, portal_type, full_name, email, password_hash, is_active, email_verified) VALUES (?, 'staff', 'Royal Palm GM', 'gm.ops@royalpalm.test', ?, 1, 1)`)
        .run(gmUid, hashPassword('StaffPass123!'));
      await db
        .prepare(`INSERT INTO employees (id, business_id, branch_id, department_id, user_id, employee_code, role, permissions_json) VALUES (?, ?, ?, NULL, ?, 'RP-GM', 'manager', ?)`)
        .run(newId('emp'), bizId, ikoyiId, gmUid, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager));
    }
    const gmLoginRes = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: 'gm.ops@royalpalm.test', password: 'StaffPass123!' })
    );
    const gmOpsCookie = gmLoginRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const prodRes = await createProductRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          departmentId: deptId,
          name: 'Ikoyi Jollof Combo',
          sellingPrice: 8500,
          openingQty: 20,
          productType: 'prepared_food',
        },
        gmOpsCookie
      )
    );
    expect(prodRes.status).toBe(201);
    const prodId = (await prodRes.json()).id as string;

    const tblId = newId('tbl');
    const tblQrToken = `qr_tbl_ikoyi_${Date.now()}`;
    await db
      .prepare(`INSERT INTO tables (id, business_id, branch_id, table_number, zone, capacity, qr_token) VALUES (?, ?, ?, 'T-10', 'Main', 4, ?)`)
      .run(tblId, bizId, ikoyiId, tblQrToken);

    const rcatId = newId('rcat');
    await db
      .prepare(`INSERT INTO room_categories (id, business_id, branch_id, name, base_price) VALUES (?, ?, ?, 'Executive Suite', 65000)`)
      .run(rcatId, bizId, ikoyiId);
    const rmId = newId('rm');
    await db
      .prepare(`INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, qr_token) VALUES (?, ?, ?, ?, 'IK-101', 65000, ?)`)
      .run(rmId, bizId, ikoyiId, rcatId, `qr_rm_ikoyi_${Date.now()}`);

    // Book & check in a real guest BEFORE closing the branch
    const checkIn = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const checkOut = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const bookRes = await receptionRoute(
      makeJsonReq(
        'http://localhost/api/staff/reception',
        'POST',
        {
          roomId: rmId,
          guestName: 'Chief Bello',
          guestPhone: '08022223333',
          checkInDate: checkIn,
          checkOutDate: checkOut,
          immediateCheckIn: true,
          depositAmount: 130000,
          paymentMethod: 'cash',
          privacyConsent: true,
        },
        gmOpsCookie
      )
    );
    expect(bookRes.status).toBe(201);
    const reservationId = (await bookRes.json()).reservationId as string;

    // Now Temporarily Close Ikoyi branch
    const closeRes = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${ikoyiId}`,
        'PATCH',
        { action: 'temporarily_close', reason: 'Renovation and electrical upgrade' },
        ceoCookie
      ),
      { params: Promise.resolve({ id: ikoyiId }) }
    );
    expect(closeRes.status).toBe(200);
    expect((await closeRes.json()).status).toBe('temporarily_closed');

    // Re-ensure delivery enabled so we test pure closure block cleanly
    await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${ikoyiId}`,
        'PATCH',
        { action: 'edit', settings: { allowDelivery: true } },
        ceoCookie
      ),
      { params: Promise.resolve({ id: ikoyiId }) }
    );

    // 1) New POS order -> blocked (403)
    const blockedOrder = await staffOrderRoute(
      makeJsonReq(
        'http://localhost/api/staff/orders',
        'POST',
        { branchId: ikoyiId, departmentId: deptId, items: [{ productId: prodId, quantity: 1 }] },
        gmOpsCookie
      )
    );
    expect(blockedOrder.status).toBe(403);
    expect((await blockedOrder.json()).code).toBe('BRANCH_TEMPORARILY_CLOSED');

    // 2) New room reservation -> blocked (403)
    const rm2Id = newId('rm');
    await db
      .prepare(`INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, qr_token) VALUES (?, ?, ?, ?, 'IK-102', 65000, ?)`)
      .run(rm2Id, bizId, ikoyiId, rcatId, `qr_rm_ikoyi2_${Date.now()}`);
    const blockedBooking = await receptionRoute(
      makeJsonReq(
        'http://localhost/api/staff/reception',
        'POST',
        {
          roomId: rm2Id,
          guestName: 'New Walkin',
          guestPhone: '08033334444',
          checkInDate: checkIn,
          checkOutDate: checkOut,
          privacyConsent: true,
        },
        gmOpsCookie
      )
    );
    expect(blockedBooking.status).toBe(403);
    expect((await blockedBooking.json()).code).toBe('BRANCH_TEMPORARILY_CLOSED');

    // 3) New shift open -> blocked (403)
    const blockedShift = await staffShiftRoute(
      makeJsonReq(`http://localhost/api/staff/shift?departmentId=${deptId}`, 'GET', undefined, gmOpsCookie)
    );
    expect(blockedShift.status).toBe(403);
    expect((await blockedShift.json()).code).toBe('BRANCH_TEMPORARILY_CLOSED');

    // 4) Opening cashier drawer -> blocked (403)
    const blockedCashier = await staffCashierPostRoute(
      makeJsonReq(
        'http://localhost/api/staff/cashier',
        'POST',
        { departmentId: deptId, openingCash: 10000 },
        gmOpsCookie
      )
    );
    expect(blockedCashier.status).toBe(403);
    expect((await blockedCashier.json()).code).toBe('BRANCH_TEMPORARILY_CLOSED');

    // 5) QR lookup & QR express order -> blocked (403), storefront branch filter reports unavailable
    const qrLookup = await publicQrRoute(
      makeJsonReq(`http://localhost/api/public/qr/${tblQrToken}`, 'GET'),
      { params: Promise.resolve({ token: tblQrToken }) }
    );
    expect(qrLookup.status).toBe(403);
    expect((await qrLookup.json()).code).toBe('BRANCH_TEMPORARILY_CLOSED');

    const qrOrder = await publicQrOrderRoute(
      makeJsonReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: tblQrToken,
        businessId: bizId,
        branchId: ikoyiId,
        items: [{ productId: prodId, quantity: 1 }],
      })
    );
    expect(qrOrder.status).toBe(403);

    const storefrontRes = await publicBusinessRoute(
      makeJsonReq(`http://localhost/api/public/businesses/${bizSlug}?branchId=${ikoyiId}`, 'GET'),
      { params: Promise.resolve({ slug: bizSlug }) }
    );
    expect(storefrontRes.status).toBe(200);
    const sfJson = await storefrontRes.json();
    expect(sfJson.branchUnavailable).toBe(true);
    expect(sfJson.requestedBranchStatus).toBe('temporarily_closed');
    expect(sfJson.requestedBranchClosedReason).toContain('Renovation');

    // 6) Existing active stay check-out & cashier GET history MUST still succeed!
    const checkoutRes = await reservationActionRoute(
      makeJsonReq(
        `http://localhost/api/staff/reception/reservations/${reservationId}/action`,
        'POST',
        { action: 'check_out' },
        gmOpsCookie
      ),
      { params: Promise.resolve({ id: reservationId }) }
    );
    expect(checkoutRes.status).toBe(200);
    expect((await checkoutRes.json()).status).toBe('checked_out');

    const cashierHistory = await staffCashierGetRoute(
      makeJsonReq(`http://localhost/api/staff/cashier?departmentId=${deptId}`, 'GET', undefined, gmOpsCookie)
    );
    expect(cashierHistory.status).toBe(200);

    // Confirm branch slot is STILL occupied while temporarily_closed!
    const subSummaryClosed = await getBusinessSubscriptionSummary(db, bizId);
    expect(subSummaryClosed.usage.temporarilyClosedBranches).toBeGreaterThanOrEqual(1);
    expect(subSummaryClosed.usage.occupiedBranches).toBe(
      subSummaryClosed.usage.liveActiveBranches + subSummaryClosed.usage.temporarilyClosedBranches
    );
    void listRes;
  });

  it('enforces subscription branch slots atomically under concurrency, counts closed branches in quota, frees slot on archive, and protects downgraded accounts', async () => {
    const db = await getDb();

    // Currently Royal Palm (Enterprise = 5 slots) has 3 occupied branches (Primary, Ikoyi closed, RP-TMP1 active)
    // Try firing 4 concurrent branch creations -> only 2 more fit (reaching 5/5); at least 2 must return 403 BRANCH_LIMIT_REACHED!
    const burst = await Promise.all([
      createBranchRoute(makeJsonReq('http://localhost/api/manager/branches', 'POST', { name: 'Burst 1', code: 'RP-B1', address: '1 A Rd', city: 'Abuja', country: 'Nigeria' }, ceoCookie)),
      createBranchRoute(makeJsonReq('http://localhost/api/manager/branches', 'POST', { name: 'Burst 2', code: 'RP-B2', address: '2 A Rd', city: 'Abuja', country: 'Nigeria' }, ceoCookie)),
      createBranchRoute(makeJsonReq('http://localhost/api/manager/branches', 'POST', { name: 'Burst 3', code: 'RP-B3', address: '3 A Rd', city: 'Abuja', country: 'Nigeria' }, ceoCookie)),
      createBranchRoute(makeJsonReq('http://localhost/api/manager/branches', 'POST', { name: 'Burst 4', code: 'RP-B4', address: '4 A Rd', city: 'Abuja', country: 'Nigeria' }, ceoCookie)),
    ]);
    const okCount = burst.filter((r) => r.status === 201).length;
    const blockedCount = burst.filter((r) => r.status === 403).length;
    expect(okCount).toBe(2);
    expect(blockedCount).toBe(2);

    const subAfterBurst = await getBusinessSubscriptionSummary(db, bizId);
    expect(subAfterBurst.usage.occupiedBranches).toBe(5);
    expect(subAfterBurst.usage.maxBranches).toBe(5);

    // Find RP-TMP1 and test Archive guards & slot release:
    const listAfterBurst = await (await listBranchesRoute(
      makeJsonReq('http://localhost/api/manager/branches', 'GET', undefined, ceoCookie)
    )).json();
    const tmpBranch = listAfterBurst.branches.find((b: { code: string }) => b.code === 'RP-TMP1');
    const ikoyiBranch = listAfterBurst.branches.find((b: { code: string }) => b.code === 'RP-IKY');

    // Archive without confirmation -> 400
    const noConfirmArch = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${tmpBranch.id}`,
        'PATCH',
        { action: 'archive', reason: 'Closing outlet' },
        ceoCookie
      ),
      { params: Promise.resolve({ id: tmpBranch.id }) }
    );
    expect(noConfirmArch.status).toBe(400);

    // Archive primary branch -> 409 PRIMARY_BRANCH_PROTECTED
    const primArch = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${primaryBranchId}`,
        'PATCH',
        { action: 'archive', reason: 'Try archive HQ', confirm: true },
        ceoCookie
      ),
      { params: Promise.resolve({ id: primaryBranchId }) }
    );
    expect(primArch.status).toBe(409);
    expect((await primArch.json()).code).toBe('PRIMARY_BRANCH_PROTECTED');

    // Archive with open shift blocked -> 409 OPEN_SHIFTS_EXIST
    const tmpDeptId = newId('dept');
    const tmpShiftId = newId('shf');
    await db.prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Tmp Bar', 'bar')`).run(tmpDeptId, bizId, tmpBranch.id);
    await db
      .prepare(
        `INSERT INTO shifts (id, business_id, branch_id, department_id, opened_by_user_id, business_date, scheduled_close_at, status)
         VALUES (?, ?, ?, ?, (SELECT owner_user_id FROM businesses WHERE id = ?), date('now'), ?, 'open')`
      )
      .run(tmpShiftId, bizId, tmpBranch.id, tmpDeptId, bizId, new Date(Date.now() + 86_400_000).toISOString());

    const openShiftArch = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${tmpBranch.id}`,
        'PATCH',
        { action: 'archive', reason: 'Retiring', confirm: true },
        ceoCookie
      ),
      { params: Promise.resolve({ id: tmpBranch.id }) }
    );
    expect(openShiftArch.status).toBe(409);
    expect((await openShiftArch.json()).code).toBe('OPEN_SHIFTS_EXIST');

    // Close shift & archive -> succeeds, releases slot 5->4!
    await db.prepare(`UPDATE shifts SET status = 'closed', closed_at = datetime('now') WHERE id = ?`).run(tmpShiftId);
    const archOk = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${tmpBranch.id}`,
        'PATCH',
        { action: 'archive', reason: 'Lease ended permanently', confirm: true },
        ceoCookie
      ),
      { params: Promise.resolve({ id: tmpBranch.id }) }
    );
    expect(archOk.status).toBe(200);
    expect((await archOk.json()).status).toBe('archived');

    // Attempting to reopen an archived branch -> 409 BRANCH_ARCHIVED
    const reopenArchived = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${tmpBranch.id}`,
        'PATCH',
        { action: 'reopen' },
        ceoCookie
      ),
      { params: Promise.resolve({ id: tmpBranch.id }) }
    );
    expect(reopenArchived.status).toBe(409);
    expect((await reopenArchived.json()).code).toBe('BRANCH_ARCHIVED');

    const subAfterArch = await getBusinessSubscriptionSummary(db, bizId);
    expect(subAfterArch.usage.occupiedBranches).toBe(4);
    expect(subAfterArch.usage.archivedBranches).toBeGreaterThanOrEqual(1);

    // Super Admin overview counts ONLY occupied slots (4, not 5)
    const saRes = await saOverviewRoute(
      makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, superAdminCookie)
    );
    const saJson = await saRes.json();
    const rpRow = saJson.businesses.find((b: { id: string }) => b.id === bizId);
    expect(Number(rpRow.branch_count)).toBe(4);

    // Simulate plan downgrade to Essential (max_branches = 1):
    // Existing 4 branches remain preserved (NOT auto-deleted), creating new or reopening Ikoyi (> 1 active) is blocked!
    const essPlan = (await db.prepare(`SELECT id, code, name, max_branches, max_staff FROM subscription_plans WHERE code = 'essential' LIMIT 1`).get()) as { id: string; code: string; name: string; max_branches: number; max_staff: number };
    await db
      .prepare(`UPDATE subscriptions SET plan_id = ?, plan_code = ?, plan_name = ?, max_branches = ?, max_staff = ? WHERE business_id = ?`)
      .run(essPlan.id, essPlan.code, essPlan.name, essPlan.max_branches, essPlan.max_staff, bizId);

    const preservedBranches = await (await listBranchesRoute(
      makeJsonReq('http://localhost/api/manager/branches', 'GET', undefined, ceoCookie)
    )).json();
    expect(preservedBranches.branches.length).toBe(5); // all 4 occupied + 1 archived preserved

    const blockedReopenAfterDowngrade = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${ikoyiBranch.id}`,
        'PATCH',
        { action: 'reopen' },
        ceoCookie
      ),
      { params: Promise.resolve({ id: ikoyiBranch.id }) }
    );
    expect(blockedReopenAfterDowngrade.status).toBe(403);
    expect((await blockedReopenAfterDowngrade.json()).code).toBe('BRANCH_LIMIT_REACHED');

    // Restore Enterprise plan and verify Ikoyi branch can now reopen cleanly!
    const entPlan = (await db.prepare(`SELECT id, code, name, max_branches, max_staff FROM subscription_plans WHERE code = 'enterprise' LIMIT 1`).get()) as { id: string; code: string; name: string; max_branches: number; max_staff: number };
    await db
      .prepare(`UPDATE subscriptions SET plan_id = ?, plan_code = ?, plan_name = ?, max_branches = ?, max_staff = ? WHERE business_id = ?`)
      .run(entPlan.id, entPlan.code, entPlan.name, entPlan.max_branches, entPlan.max_staff, bizId);

    const reopenOk = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${ikoyiBranch.id}`,
        'PATCH',
        { action: 'reopen', reason: 'Renovation finished' },
        ceoCookie
      ),
      { params: Promise.resolve({ id: ikoyiBranch.id }) }
    );
    expect(reopenOk.status).toBe(200);
    expect((await reopenOk.json()).status).toBe('active');
  });

  it('enforces branch manager, delegatedBranchIds, accountant, cross-branch loss-prevention alerts & employee/rider transfers', async () => {
    const db = await getDb();
    const listJson = await (await listBranchesRoute(
      makeJsonReq('http://localhost/api/manager/branches', 'GET', undefined, ceoCookie)
    )).json();
    const ikoyiBranch = listJson.branches.find((b: { code: string }) => b.code === 'RP-IKY');
    const burstBranch = listJson.branches.find((b: { status: string; id: string }) => b.status === 'active' && b.id !== primaryBranchId && b.id !== ikoyiBranch.id);
    const archivedBranch = listJson.branches.find((b: { status: string }) => b.status === 'archived');
    expect(ikoyiBranch && burstBranch && archivedBranch).toBeTruthy();

    // Create product in Ikoyi to verify cross-branch product isolation in orders
    const gmLoginCross = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: 'gm.ops@royalpalm.test', password: 'StaffPass123!' })
    );
    const gmOpsCookie = gmLoginCross.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const ikoyiDept = (await db.prepare(`SELECT id FROM departments WHERE branch_id = ? LIMIT 1`).get(ikoyiBranch.id)) as { id: string };
    const ikoyiProdRes = await createProductRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        { departmentId: ikoyiDept.id, name: 'Ikoyi Cocktail', sellingPrice: 5000, openingQty: 15, productType: 'beverage' },
        gmOpsCookie
      )
    );
    const ikoyiProdId = (await ikoyiProdRes.json()).id as string;

    // Attempting to order Ikoyi product inside Primary branch -> 403 FORBIDDEN_BRANCH
    const crossBranchProductOrder = await staffOrderRoute(
      makeJsonReq(
        'http://localhost/api/staff/orders',
        'POST',
        { branchId: primaryBranchId, items: [{ productId: ikoyiProdId, quantity: 1 }] },
        gmOpsCookie
      )
    );
    expect(crossBranchProductOrder.status).toBe(403);
    expect((await crossBranchProductOrder.json()).code).toBe('FORBIDDEN_BRANCH');

    // Create Branch Manager assigned strictly to Primary Branch initially
    const bmRes = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Tunde Branch Manager',
          email: 'tunde.bm@royalpalm.test',
          password: 'Password123!',
          role: 'branch_manager',
          branchId: primaryBranchId,
        },
        ceoCookie
      )
    );
    expect(bmRes.status).toBe(201);
    const bmJson = await bmRes.json();
    const bmEmpId = bmJson.id as string;
    const bmUserId = bmJson.userId as string;

    const bmLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'tunde.bm@royalpalm.test',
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
    const bmCookie = bmChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Branch manager CANNOT create or temporarily close branches -> 403
    const bmCreateBr = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        { name: 'Unauthorized BM Branch', code: 'UNAUTH', address: '1 Rd', city: 'Lagos', country: 'Nigeria' },
        bmCookie
      )
    );
    expect(bmCreateBr.status).toBe(403);

    // Branch manager CANNOT access Ikoyi overview, employees, or foreign business branch -> 403 + logs cross_branch_attempt!
    const bmCrossOv = await getOverviewRoute(
      makeJsonReq(`http://localhost/api/manager/overview?branchId=${ikoyiBranch.id}`, 'GET', undefined, bmCookie)
    );
    expect(bmCrossOv.status).toBe(403);
    const lpRow = await db
      .prepare(`SELECT id, alert_type FROM loss_prevention_alerts WHERE business_id = ? AND employee_user_id = ? AND alert_type = 'cross_branch_attempt' LIMIT 1`)
      .get(bizId, bmUserId);
    expect(lpRow).toBeTruthy();

    const bmCrossTenant = await getOverviewRoute(
      makeJsonReq(`http://localhost/api/manager/overview?branchId=${foreignBranchId}`, 'GET', undefined, bmCookie)
    );
    expect(bmCrossTenant.status).toBe(403);

    const foreignCeoCross = await getOverviewRoute(
      makeJsonReq(`http://localhost/api/manager/overview?branchId=${primaryBranchId}`, 'GET', undefined, foreignCeoCookie)
    );
    expect(foreignCeoCross.status).toBe(403);

    // Branch manager CANNOT delegate branches to anyone -> 403
    const bmSelfDelegate = await patchEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bmEmpId, delegatedBranchIds: [ikoyiBranch.id] },
        bmCookie
      )
    );
    expect(bmSelfDelegate.status).toBe(403);

    // Transferring employee into an archived branch -> 409 BRANCH_ARCHIVED
    const transferArchived = await patchEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bmEmpId, branchId: archivedBranch.id },
        ceoCookie
      )
    );
    expect(transferArchived.status).toBe(409);
    expect((await transferArchived.json()).code).toBe('BRANCH_ARCHIVED');

    // CEO grants delegatedBranchIds: [ikoyiBranch.id] to Branch Manager -> revokes old BM session, logs audit!
    const grantDelegate = await patchEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'PATCH',
        { id: bmEmpId, delegatedBranchIds: [ikoyiBranch.id] },
        ceoCookie
      )
    );
    expect(grantDelegate.status).toBe(200);

    // Old bmCookie MUST now be invalidated (401/403)!
    const oldSessionAfterChange = await getOverviewRoute(
      makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, bmCookie)
    );
    expect(oldSessionAfterChange.status).toBe(401);

    // Fresh BM login gains access to BOTH Primary AND Ikoyi, while still blocked from Burst branch!
    const bmLogin2 = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'tunde.bm@royalpalm.test',
        password: 'ActivePassword123!',
      })
    );
    const bmCookie2 = bmLogin2.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const bmOvIkoyi = await getOverviewRoute(
      makeJsonReq(`http://localhost/api/manager/overview?branchId=${ikoyiBranch.id}`, 'GET', undefined, bmCookie2)
    );
    expect(bmOvIkoyi.status).toBe(200);

    const bmOvBurst = await getOverviewRoute(
      makeJsonReq(`http://localhost/api/manager/overview?branchId=${burstBranch.id}`, 'GET', undefined, bmCookie2)
    );
    expect(bmOvBurst.status).toBe(403);

    const rtTokenRes = await realtimeTokenRoute(
      makeJsonReq('http://localhost/api/realtime/token', 'GET', undefined, bmCookie2)
    );
    expect(rtTokenRes.status).toBe(200);

    // Create Accountant in Primary Branch with delegatedBranchIds: [ikoyiBranch.id]
    const accRes = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Bola Branch Accountant',
          email: 'bola.acc@royalpalm.test',
          password: 'Password123!',
          role: 'accountant',
          branchId: primaryBranchId,
          delegatedBranchIds: [ikoyiBranch.id],
          permissions: ['accountant.portal', 'reports.department'],
        },
        ceoCookie
      )
    );
    expect(accRes.status).toBe(201);
    const accLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'bola.acc@royalpalm.test',
        password: 'Password123!',
      })
    );
    const accChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        accLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    const accCookie = accChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const accIkoyi = await accountantDashboardRoute(
      makeJsonReq(`http://localhost/api/accountant/dashboard?branchId=${ikoyiBranch.id}`, 'GET', undefined, accCookie)
    );
    expect(accIkoyi.status).toBe(200);

    const accBurstBlocked = await accountantDashboardRoute(
      makeJsonReq(`http://localhost/api/accountant/dashboard?branchId=${burstBranch.id}`, 'GET', undefined, accCookie)
    );
    expect(accBurstBlocked.status).toBe(403);

    const accStreamOk = await accountantStreamRoute(
      makeJsonReq(`http://localhost/api/accountant/stream?branchId=${ikoyiBranch.id}`, 'GET', undefined, accCookie)
    );
    expect(accStreamOk.status).toBe(200);
    await accStreamOk.body?.cancel();

    const staffStreamBlocked = await staffOrdersStreamRoute(
      makeJsonReq(`http://localhost/api/staff/orders/stream?branchId=${burstBranch.id}`, 'GET', undefined, bmCookie2)
    );
    expect(staffStreamBlocked.status).toBe(403);

    // Rider creation, branch transfer sync (`riders.branch_id` + `employees.branch_id` + session revocation), and event `branchId`
    const riderCreateRes = await createRiderRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'POST',
        {
          fullName: 'Musa Rider',
          email: 'musa.rider@royalpalm.test',
          phone: '08055556666',
          password: 'Password123!',
          branchId: primaryBranchId,
          riderType: 'in_house',
          vehicleType: 'motorcycle',
        },
        bmCookie2
      )
    );
    expect(riderCreateRes.status).toBe(201);
    const riderId = (await riderCreateRes.json()).rider.id as string;

    const riderTransferRes = await patchRiderRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'PATCH',
        { riderId, branchId: ikoyiBranch.id },
        bmCookie2
      )
    );
    expect(riderTransferRes.status).toBe(200);

    const riderRow = (await db.prepare(`SELECT branch_id, user_id FROM riders WHERE id = ?`).get(riderId)) as {
      branch_id: string;
      user_id: string;
    };
    expect(riderRow.branch_id).toBe(ikoyiBranch.id);
    const riderEmp = (await db
      .prepare(`SELECT branch_id FROM employees WHERE business_id = ? AND user_id = ?`)
      .get(bizId, riderRow.user_id)) as { branch_id: string } | undefined;
    expect(riderEmp?.branch_id).toBe(ikoyiBranch.id);

    // Verify BM viewing Ikoyi riders works while Burst riders fails with 403
    const bmRidersIkoyi = await listRidersRoute(
      makeJsonReq(`http://localhost/api/manager/delivery/riders?branchId=${ikoyiBranch.id}`, 'GET', undefined, bmCookie2)
    );
    expect(bmRidersIkoyi.status).toBe(200);

    const bmRidersBurst = await listRidersRoute(
      makeJsonReq(`http://localhost/api/manager/delivery/riders?branchId=${burstBranch.id}`, 'GET', undefined, bmCookie2)
    );
    expect(bmRidersBurst.status).toBe(403);

    // Verify setRiderAvailability emits event with exact transferred branchId
    const seenEvents: Array<{ branchId?: string | null; type: string }> = [];
    const unsub = subscribeBusinessEvents(bizId, (ev) => {
      seenEvents.push({ branchId: ev.branchId, type: ev.type });
    });
    await setRiderAvailability(db, riderId, 'available');
    unsub();
    expect(seenEvents.some((e) => e.type === 'delivery_update' && e.branchId === ikoyiBranch.id)).toBe(true);
    void listEmployeesRoute;
    void primaryDeptId;
  });
});
