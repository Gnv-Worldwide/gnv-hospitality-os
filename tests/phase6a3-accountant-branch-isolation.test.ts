import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase6a3-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'phase6a3-test-strong-auth-secret-32chars';

import { closeDbForTest, getDb, newId, withTransaction } from '@/lib/db/client';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { applyPaymentToFolio } from '@/lib/domain/folios';
import { emitBusinessEvent } from '@/lib/events/bus';
import { POST as businessesRegisterPost } from '@/app/api/businesses/register/route';
import { POST as customerRegisterPost } from '@/app/api/auth/register/route';
import { GET as accountantDashboardGet } from '@/app/api/accountant/dashboard/route';
import { GET as accountantStreamGet } from '@/app/api/accountant/stream/route';
import { POST as accountantFolioRefundPost } from '@/app/api/accountant/folios/[id]/refund/route';
import { POST as accountantTransfersReviewPost } from '@/app/api/accountant/transfers/review/route';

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

async function readStreamChunks(
  res: Response,
  trigger: () => void,
  waitMs = 150
): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let collected = '';
  let reading = true;

  const pump = (async () => {
    while (reading) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) collected += decoder.decode(value, { stream: true });
    }
  })();

  await new Promise((r) => setTimeout(r, 30));
  trigger();
  await new Promise((r) => setTimeout(r, waitMs));
  reading = false;
  await reader.cancel().catch(() => {});
  await pump.catch(() => {});
  return collected;
}

describe('Phase 6A.3: Accountant Branch Isolation, RBAC & Transfer Atomicity', () => {
  let bizAId = '';
  let branchA1Id = '';
  let branchA2Id = '';
  let deptA1KitchenId = '';
  let deptA1BarId = '';
  let deptA2BarId = '';
  let prodA1KitId = '';
  let prodA1BarId = '';
  let prodA2BarId = '';
  let bankA1Id = '';
  let bankA2Id = '';

  let bizBId = '';
  let branchBId = '';
  let deptBId = '';
  let prodBId = '';
  let bankBId = '';

  let customerId = '';
  let customerUserId = '';

  let ceoACookie = '';
  let centralAccountantCookie = '';
  let restrictedBranch1AccountantCookie = '';
  let strippedAccountantCookie = '';
  let strippedManagerCookie = '';
  let defaultBranch1ManagerCookie = '';
  let portalGrantedBranch1ManagerCookie = '';
  let branch1KitchenRefundStaffCookie = '';
  let bizBCeoCookie = '';
  let bizBAccountantCookie = '';

  let folioA1PaidId = '';
  let folioA2PaidId = '';
  let folioA1MultiDeptId = '';
  let folioA1BarChargeId = '';
  let folioBPaidId = '';

  let transferA1Id = '';
  let transferA2Id = '';
  let transferRaceId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const regA = await (
      await businessesRegisterPost(
        makeReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Meridian Horizon Hotels',
          category: 'Restaurants',
          address: '12 Adeola Odeku',
          city: 'Lagos',
          state: 'Lagos',
          ownerName: 'Ada Meridian',
          ownerEmail: 'ceo@meridianhorizon.test',
          ownerPhone: '+2348021113301',
          ownerPassword: 'MeridianPassword6A3!',
          ownerDateOfBirth: '1988-05-14',
          startMode: 'trial',
          requireEmailVerification: false,
        })
      )
    ).json();
    bizAId = regA.business.id;
    branchA1Id = regA.business.primaryBranchId;

    const regB = await (
      await businessesRegisterPost(
        makeReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Crestline Dining',
          category: 'Restaurants',
          address: '45 Aminu Kano',
          city: 'Abuja',
          state: 'FCT',
          ownerName: 'Musa Crest',
          ownerEmail: 'ceo@crestlinedining.test',
          ownerPhone: '+2348021113302',
          ownerPassword: 'CrestlinePassword6A3!',
          ownerDateOfBirth: '1988-05-14',
          startMode: 'trial',
          requireEmailVerification: false,
        })
      )
    ).json();
    bizBId = regB.business.id;
    branchBId = regB.business.primaryBranchId;

    // Create Branch A2
    branchA2Id = newId('br');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, is_primary, is_active)
         VALUES (?, ?, 'Abuja Maitama Branch', 'ABJ', '88 Maitama', 'Abuja', 'FCT', 'Nigeria', 0, 1)`
      )
      .run(branchA2Id, bizAId);

    const a1Depts = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ? AND branch_id = ?`)
      .all(bizAId, branchA1Id)) as Array<{ id: string; type: string }>;
    deptA1KitchenId = a1Depts.find((d) => d.type === 'kitchen')!.id;
    deptA1BarId = a1Depts.find((d) => d.type === 'bar')?.id || a1Depts[0].id;
    if (deptA1BarId === deptA1KitchenId) {
      deptA1BarId = newId('dpt');
      await db
        .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Main Bar', 'bar')`)
        .run(deptA1BarId, bizAId, branchA1Id);
    }

    deptA2BarId = newId('dpt');
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Maitama Lounge', 'bar')`)
      .run(deptA2BarId, bizAId, branchA2Id);

    deptBId = ((await db.prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`).get(bizBId)) as { id: string }).id;

    // Receiving bank accounts scoped to branch
    bankA1Id = newId('bba');
    bankA2Id = newId('bba');
    bankBId = newId('bba');
    await db
      .prepare(
        `INSERT INTO business_bank_accounts (id, business_id, branch_id, bank_name, account_name, account_number, purpose, is_default, is_active)
         VALUES (?, ?, ?, 'GTBank Lagos', 'Meridian VI', '0111000011', 'main', 1, 1)`
      )
      .run(bankA1Id, bizAId, branchA1Id);
    await db
      .prepare(
        `INSERT INTO business_bank_accounts (id, business_id, branch_id, bank_name, account_name, account_number, purpose, is_default, is_active)
         VALUES (?, ?, ?, 'Zenith Abuja', 'Meridian Maitama', '0222000022', 'main', 0, 1)`
      )
      .run(bankA2Id, bizAId, branchA2Id);
    await db
      .prepare(
        `INSERT INTO business_bank_accounts (id, business_id, branch_id, bank_name, account_name, account_number, purpose, is_default, is_active)
         VALUES (?, ?, ?, 'Access Abuja', 'Crestline Dining', '0333000033', 'main', 1, 1)`
      )
      .run(bankBId, bizBId, branchBId);

    // Products
    prodA1KitId = newId('prd');
    prodA1BarId = newId('prd');
    prodA2BarId = newId('prd');
    prodBId = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Lagos Seafood Platter', 'LSP-1', 'prepared_food', 'plate', 4000, 12000, 100, 100, 1)`
      )
      .run(prodA1KitId, bizAId, branchA1Id, deptA1KitchenId);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'VI Mojito Carafe', 'VMC-1', 'beverage', 'jug', 2000, 8000, 100, 100, 1)`
      )
      .run(prodA1BarId, bizAId, branchA1Id, deptA1BarId);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Maitama Reserve', 'MTR-1', 'beverage', 'bottle', 5000, 20000, 100, 100, 1)`
      )
      .run(prodA2BarId, bizAId, branchA2Id, deptA2BarId);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Crest Grill', 'CG-1', 'prepared_food', 'plate', 3000, 10000, 100, 100, 1)`
      )
      .run(prodBId, bizBId, branchBId, deptBId);

    // Users & role fixtures
    const ceoARow = (await db
      .prepare(`SELECT user_id FROM employees WHERE business_id = ? AND role = 'ceo' LIMIT 1`)
      .get(bizAId)) as { user_id: string };
    ceoACookie = `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: ceoARow.user_id, businessId: bizAId, branchId: branchA1Id, deviceInfo: 't' })).signedCookie}`;

    const ceoBRow = (await db
      .prepare(`SELECT user_id FROM employees WHERE business_id = ? AND role = 'ceo' LIMIT 1`)
      .get(bizBId)) as { user_id: string };
    bizBCeoCookie = `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: ceoBRow.user_id, businessId: bizBId, branchId: branchBId, deviceInfo: 't' })).signedCookie}`;

    const makeStaff = async (
      bizId: string,
      brId: string,
      deptId: string | null,
      email: string,
      name: string,
      role: keyof typeof ROLE_DEFAULT_PERMISSIONS,
      perms: string[]
    ) => {
      const uid = newId('usr');
      await db
        .prepare(`INSERT INTO users (id, email, full_name, password_hash, portal_type, email_verified) VALUES (?, ?, ?, 'h', 'staff', 1)`)
        .run(uid, email, name);
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, employee_code, role, permissions_json, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        )
        .run(newId('emp'), uid, bizId, brId, deptId, `E-${uid.slice(-5)}`, role, JSON.stringify(perms));
      const { signedCookie } = await createUserSession({ userId: uid, businessId: bizId, branchId: brId, deviceInfo: 't' });
      return `${SESSION_COOKIE_NAME}=${signedCookie}`;
    };

    centralAccountantCookie = await makeStaff(
      bizAId,
      branchA1Id,
      null,
      'central.acc@meridian.test',
      'Tunde Central Accountant',
      'accountant',
      [...ROLE_DEFAULT_PERMISSIONS.accountant, PERMISSIONS.POS_REFUND_ISSUE]
    );
    restrictedBranch1AccountantCookie = await makeStaff(
      bizAId,
      branchA1Id,
      null,
      'branch1.acc@meridian.test',
      'Lagos Branch Accountant',
      'accountant',
      [PERMISSIONS.ACCOUNTANT_PORTAL, PERMISSIONS.POS_PAYMENTS_COLLECT, PERMISSIONS.POS_REFUND_ISSUE]
    );
    strippedAccountantCookie = await makeStaff(
      bizAId,
      branchA1Id,
      null,
      'stripped.acc@meridian.test',
      'Revoked Accountant',
      'accountant',
      [PERMISSIONS.REPORTS_DEPARTMENT]
    );
    strippedManagerCookie = await makeStaff(
      bizAId,
      branchA1Id,
      null,
      'stripped.mgr@meridian.test',
      'Revoked Manager',
      'manager',
      [PERMISSIONS.POS_ORDERS_VIEW, PERMISSIONS.REPORTS_DEPARTMENT]
    );
    defaultBranch1ManagerCookie = await makeStaff(
      bizAId,
      branchA1Id,
      null,
      'bm1.default@meridian.test',
      'Branch 1 Manager',
      'branch_manager',
      ROLE_DEFAULT_PERMISSIONS.branch_manager
    );
    portalGrantedBranch1ManagerCookie = await makeStaff(
      bizAId,
      branchA1Id,
      null,
      'bm1.portal@meridian.test',
      'Portal-Granted Branch 1 Manager',
      'branch_manager',
      [
        ...ROLE_DEFAULT_PERMISSIONS.branch_manager,
        PERMISSIONS.ACCOUNTANT_PORTAL,
        PERMISSIONS.ACCOUNTING_MANAGE,
      ]
    );
    branch1KitchenRefundStaffCookie = await makeStaff(
      bizAId,
      branchA1Id,
      deptA1KitchenId,
      'kit.ref@meridian.test',
      'Kitchen Refund Lead',
      'supervisor',
      [PERMISSIONS.POS_ORDERS_VIEW, PERMISSIONS.POS_REFUND_ISSUE]
    );
    bizBAccountantCookie = await makeStaff(
      bizBId,
      branchBId,
      null,
      'acc@crestline.test',
      'Crestline Accountant',
      'accountant',
      ROLE_DEFAULT_PERMISSIONS.accountant
    );

    const custJson = await (
      await customerRegisterPost(
        makeReq('http://localhost/api/auth/register', 'POST', {
          fullName: 'Ngozi Guest',
          email: 'ngozi.p6a3@test.com',
          phone: '+2348099998888',
          password: 'CustomerPass6A3!',
        })
      )
    ).json();
    customerUserId = custJson.user.id;
    customerId = custJson.user.customerId;

    // Create settled folios in Branch A1, Branch A2, Multi-Dept A1, and Biz B
    const ordA1 = await withTransaction(async (tx) => {
      const o = await createAndRouteOrder(tx, {
        businessId: bizAId,
        branchId: branchA1Id,
        customerId,
        customerName: 'Ngozi Guest',
        orderType: 'dine_in',
        items: [{ productId: prodA1KitId, quantity: 1 }],
      });
      await applyPaymentToFolio(tx, {
        businessId: bizAId,
        folioId: o.folioId,
        bankAccountId: bankA1Id,
        payments: [{ method: 'cash', amount: o.totalAmount }],
        actorName: 'Cashier VI',
      });
      return o;
    });
    folioA1PaidId = ordA1.folioId;

    const ordA2 = await withTransaction(async (tx) => {
      const o = await createAndRouteOrder(tx, {
        businessId: bizAId,
        branchId: branchA2Id,
        customerId,
        customerName: 'Ngozi Guest',
        orderType: 'dine_in',
        items: [{ productId: prodA2BarId, quantity: 1 }],
      });
      await applyPaymentToFolio(tx, {
        businessId: bizAId,
        folioId: o.folioId,
        bankAccountId: bankA2Id,
        payments: [{ method: 'pos_card', amount: o.totalAmount }],
        actorName: 'Cashier Abuja',
      });
      return o;
    });
    folioA2PaidId = ordA2.folioId;

    const ordA1BarOnly = await withTransaction(async (tx) => {
      const o = await createAndRouteOrder(tx, {
        businessId: bizAId,
        branchId: branchA1Id,
        customerId,
        customerName: 'Bar Only Guest',
        orderType: 'dine_in',
        items: [{ productId: prodA1BarId, quantity: 1 }],
      });
      await applyPaymentToFolio(tx, {
        businessId: bizAId,
        folioId: o.folioId,
        payments: [{ method: 'cash', amount: o.totalAmount }],
        actorName: 'Bar Cashier',
      });
      return o;
    });
    folioA1MultiDeptId = ordA1BarOnly.folioId;
    const barChg = (await db
      .prepare(`SELECT id FROM folio_charges WHERE folio_id = ? LIMIT 1`)
      .get(folioA1MultiDeptId)) as { id: string };
    folioA1BarChargeId = barChg.id;

    const ordB = await withTransaction(async (tx) => {
      const o = await createAndRouteOrder(tx, {
        businessId: bizBId,
        branchId: branchBId,
        customerId,
        customerName: 'Crest Guest',
        orderType: 'dine_in',
        items: [{ productId: prodBId, quantity: 1 }],
      });
      await applyPaymentToFolio(tx, {
        businessId: bizBId,
        folioId: o.folioId,
        bankAccountId: bankBId,
        payments: [{ method: 'cash', amount: o.totalAmount }],
        actorName: 'Crest Cashier',
      });
      return o;
    });
    folioBPaidId = ordB.folioId;

    // Unpaid orders + pending bank transfer submissions in Branch A1, Branch A2, and one for race test in A1
    const mkPendingTransfer = async (brId: string, prodId: string, bankAccId: string, refCode: string) => {
      const o = await withTransaction((tx) =>
        createAndRouteOrder(tx, {
          businessId: bizAId,
          branchId: brId,
          customerId,
          customerUserId,
          customerName: 'Ngozi Guest',
          orderType: 'takeaway',
          paymentChoice: 'bank_transfer',
          items: [{ productId: prodId, quantity: 1 }],
        })
      );
      const sid = newId('bts');
      await db
        .prepare(
          `INSERT INTO bank_transfer_submissions
           (id, submission_ref, business_id, branch_id, bank_account_id, folio_id, order_id, customer_id, customer_name, expected_amount, transfer_reference, sender_name, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Ngozi Guest', ?, ?, 'Ngozi', 'awaiting_verification')`
        )
        .run(sid, `TRF-${refCode}`, bizAId, brId, bankAccId, o.folioId, o.orderId, customerId, o.totalAmount, `NIP-${refCode}`);
      return sid;
    };

    transferA1Id = await mkPendingTransfer(branchA1Id, prodA1KitId, bankA1Id, 'A1-01');
    transferA2Id = await mkPendingTransfer(branchA2Id, prodA2BarId, bankA2Id, 'A2-02');
    transferRaceId = await mkPendingTransfer(branchA1Id, prodA1KitId, bankA1Id, 'RACE-03');
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore cleanup error
    }
  });

  it('1. GET /api/accountant/dashboard enforces portal permissions, branch isolation & central accounting scoping', async () => {
    // Default branch_manager lacks portal access -> 403
    const defBm = await accountantDashboardGet(
      makeReq('http://localhost/api/accountant/dashboard', 'GET', undefined, defaultBranch1ManagerCookie)
    );
    expect(defBm.status).toBe(403);

    // Stripped accountant & stripped manager lacking explicit accounting permissions -> 403
    expect(
      (await accountantDashboardGet(makeReq('http://localhost/api/accountant/dashboard', 'GET', undefined, strippedAccountantCookie))).status
    ).toBe(403);
    expect(
      (await accountantDashboardGet(makeReq('http://localhost/api/accountant/dashboard', 'GET', undefined, strippedManagerCookie))).status
    ).toBe(403);

    // Branch 1 manager even with portal perms granted sees ONLY Branch 1 & cannot query Branch 2
    const bmPortalOwn = await accountantDashboardGet(
      makeReq('http://localhost/api/accountant/dashboard', 'GET', undefined, portalGrantedBranch1ManagerCookie)
    );
    expect(bmPortalOwn.status).toBe(200);
    const bmOwnJson = await bmPortalOwn.json();
    expect(bmOwnJson.folios.every((f: { branch_id: string }) => f.branch_id === branchA1Id)).toBe(true);
    expect(bmOwnJson.payments.every((p: { branch_id: string }) => p.branch_id === branchA1Id)).toBe(true);
    expect(bmOwnJson.pendingTransfers.every((t: { branch_id: string }) => t.branch_id === branchA1Id)).toBe(true);
    expect(bmOwnJson.pendingTransfers.some((t: { id: string }) => t.id === transferA2Id)).toBe(false);
    expect(bmOwnJson.filters.branches.map((b: { id: string }) => b.id)).toEqual([branchA1Id]);

    const bmCrossBranch = await accountantDashboardGet(
      makeReq(`http://localhost/api/accountant/dashboard?branchId=${branchA2Id}`, 'GET', undefined, portalGrantedBranch1ManagerCookie)
    );
    expect(bmCrossBranch.status).toBe(403);

    // Restricted accountant (missing accounting.manage) is strictly locked to Branch 1
    const restAccCross = await accountantDashboardGet(
      makeReq(`http://localhost/api/accountant/dashboard?branchId=${branchA2Id}`, 'GET', undefined, restrictedBranch1AccountantCookie)
    );
    expect(restAccCross.status).toBe(403);
    const restAccOwn = await (
      await accountantDashboardGet(makeReq('http://localhost/api/accountant/dashboard', 'GET', undefined, restrictedBranch1AccountantCookie))
    ).json();
    expect(restAccOwn.pendingTransfers.some((t: { id: string }) => t.id === transferA2Id)).toBe(false);

    // Cross-business branchId probe returns 403 and records critical cross_tenant_attempt
    const crossBizBranch = await accountantDashboardGet(
      makeReq(`http://localhost/api/accountant/dashboard?branchId=${branchBId}`, 'GET', undefined, centralAccountantCookie)
    );
    expect(crossBizBranch.status).toBe(403);

    // Central Accountant (with explicit portal + accounting.manage) sees ALL branches & can filter by Branch 2 cleanly
    const centralAll = await (
      await accountantDashboardGet(makeReq('http://localhost/api/accountant/dashboard', 'GET', undefined, centralAccountantCookie))
    ).json();
    expect(centralAll.filters.branches.length).toBeGreaterThanOrEqual(2);
    expect(centralAll.pendingTransfers.some((t: { id: string }) => t.id === transferA1Id)).toBe(true);
    expect(centralAll.pendingTransfers.some((t: { id: string }) => t.id === transferA2Id)).toBe(true);

    const centralBranch2 = await (
      await accountantDashboardGet(
        makeReq(`http://localhost/api/accountant/dashboard?branchId=${branchA2Id}`, 'GET', undefined, centralAccountantCookie)
      )
    ).json();
    expect(centralBranch2.folios.every((f: { branch_id: string }) => f.branch_id === branchA2Id)).toBe(true);
    expect(centralBranch2.pendingTransfers.every((t: { branch_id: string }) => t.branch_id === branchA2Id)).toBe(true);
    expect(centralBranch2.pendingTransfers.some((t: { id: string }) => t.id === transferA2Id)).toBe(true);
  });

  it('2. GET /api/accountant/stream filters live events by branch for branch-scoped roles & blocks cross-branch subscriptions', async () => {
    // Branch-scoped manager cannot subscribe to Branch 2 stream
    const bmStreamCross = await accountantStreamGet(
      makeReq(`http://localhost/api/accountant/stream?branchId=${branchA2Id}`, 'GET', undefined, portalGrantedBranch1ManagerCookie)
    );
    expect(bmStreamCross.status).toBe(403);

    // Branch-scoped accountant subscribed unfiltered only receives Branch 1 events, NOT Branch 2 events
    const scopedRes = await accountantStreamGet(
      makeReq('http://localhost/api/accountant/stream', 'GET', undefined, restrictedBranch1AccountantCookie)
    );
    expect(scopedRes.status).toBe(200);
    const scopedOut = await readStreamChunks(scopedRes, () => {
      emitBusinessEvent({
        type: 'payment',
        businessId: bizAId,
        branchId: branchA2Id,
        reference: 'EVT-SECRET-B2',
        amount: 99999,
        summary: 'Branch 2 confidential settlement',
        timestamp: new Date().toISOString(),
      });
      emitBusinessEvent({
        type: 'payment',
        businessId: bizAId,
        branchId: branchA1Id,
        reference: 'EVT-ALLOWED-B1',
        amount: 5000,
        summary: 'Branch 1 visible settlement',
        timestamp: new Date().toISOString(),
      });
    });
    expect(scopedOut).not.toContain('EVT-SECRET-B2');
    expect(scopedOut).toContain('EVT-ALLOWED-B1');

    // Central Accountant receives events from both Branch 1 & Branch 2 (and never Business B)
    const centralRes = await accountantStreamGet(
      makeReq('http://localhost/api/accountant/stream', 'GET', undefined, centralAccountantCookie)
    );
    expect(centralRes.status).toBe(200);
    const centralOut = await readStreamChunks(centralRes, () => {
      emitBusinessEvent({
        type: 'payment',
        businessId: bizBId,
        branchId: branchBId,
        reference: 'EVT-BIZ-B-LEAK',
        amount: 7777,
        summary: 'Other business settlement',
        timestamp: new Date().toISOString(),
      });
      emitBusinessEvent({
        type: 'payment',
        businessId: bizAId,
        branchId: branchA2Id,
        reference: 'EVT-CENTRAL-B2',
        amount: 20000,
        summary: 'Central visibility check',
        timestamp: new Date().toISOString(),
      });
    });
    expect(centralOut).not.toContain('EVT-BIZ-B-LEAK');
    expect(centralOut).toContain('EVT-CENTRAL-B2');
  });

  it('3. POST /api/accountant/folios/[id]/refund blocks cross-branch, cross-department & cross-tenant refunds while preserving authorized refunds', async () => {
    // Branch 1 manager CANNOT refund Branch 2 folio -> 403
    const bmCrossBranchRefund = await accountantFolioRefundPost(
      makeReq(
        `http://localhost/api/accountant/folios/${folioA2PaidId}/refund`,
        'POST',
        { amount: 1000, paymentMethod: 'cash', reason: 'Cross branch attempt' },
        defaultBranch1ManagerCookie
      ),
      { params: Promise.resolve({ id: folioA2PaidId }) }
    );
    expect(bmCrossBranchRefund.status).toBe(403);

    // Cross-business CEO CANNOT refund Biz B's folio -> 403
    const crossBizRefund = await accountantFolioRefundPost(
      makeReq(
        `http://localhost/api/accountant/folios/${folioBPaidId}/refund`,
        'POST',
        { amount: 1000, paymentMethod: 'cash', reason: 'Cross biz attempt' },
        ceoACookie
      ),
      { params: Promise.resolve({ id: folioBPaidId }) }
    );
    expect(crossBizRefund.status).toBe(403);

    // Kitchen refund supervisor CANNOT refund a Bar charge on folio -> 403
    const crossDeptChargeRefund = await accountantFolioRefundPost(
      makeReq(
        `http://localhost/api/accountant/folios/${folioA1MultiDeptId}/refund`,
        'POST',
        { amount: 1000, folioChargeId: folioA1BarChargeId, paymentMethod: 'cash', reason: 'Wrong dept' },
        branch1KitchenRefundStaffCookie
      ),
      { params: Promise.resolve({ id: folioA1MultiDeptId }) }
    );
    expect(crossDeptChargeRefund.status).toBe(403);

    // Kitchen refund supervisor CANNOT refund Bar-only folio even without folioChargeId -> 403
    const crossDeptFolioRefund = await accountantFolioRefundPost(
      makeReq(
        `http://localhost/api/accountant/folios/${folioA1MultiDeptId}/refund`,
        'POST',
        { amount: 1000, paymentMethod: 'cash', reason: 'Wrong dept folio' },
        branch1KitchenRefundStaffCookie
      ),
      { params: Promise.resolve({ id: folioA1MultiDeptId }) }
    );
    expect(crossDeptFolioRefund.status).toBe(403);

    // Branch 1 manager CAN refund Branch 1 folio -> 201
    const bmOwnRefund = await accountantFolioRefundPost(
      makeReq(
        `http://localhost/api/accountant/folios/${folioA1PaidId}/refund`,
        'POST',
        { amount: 1000, paymentMethod: 'cash', reason: 'Legitimate branch 1 manager adjustment' },
        defaultBranch1ManagerCookie
      ),
      { params: Promise.resolve({ id: folioA1PaidId }) }
    );
    expect(bmOwnRefund.status).toBe(201);

    // Central Accountant CAN refund Branch 2 folio -> 201
    const centralB2Refund = await accountantFolioRefundPost(
      makeReq(
        `http://localhost/api/accountant/folios/${folioA2PaidId}/refund`,
        'POST',
        { amount: 2000, paymentMethod: 'cash', reason: 'Legitimate central refund on Maitama folio' },
        centralAccountantCookie
      ),
      { params: Promise.resolve({ id: folioA2PaidId }) }
    );
    expect(centralB2Refund.status).toBe(201);
  });

  it('4. POST /api/accountant/transfers/review enforces branch & business ownership, blocks tampered refs & stops duplicate concurrent approvals', async () => {
    const db = await getDb();

    // Cross-business accountant cannot approve Biz A transfer -> 404
    const crossBizTransfer = await accountantTransfersReviewPost(
      makeReq(
        'http://localhost/api/accountant/transfers/review',
        'POST',
        { submissionId: transferA1Id, action: 'approve' },
        bizBAccountantCookie
      )
    );
    expect(crossBizTransfer.status).toBe(404);

    // Default branch_manager lacks portal access -> 403
    const bmDefaultTransfer = await accountantTransfersReviewPost(
      makeReq(
        'http://localhost/api/accountant/transfers/review',
        'POST',
        { submissionId: transferA1Id, action: 'approve' },
        defaultBranch1ManagerCookie
      )
    );
    expect(bmDefaultTransfer.status).toBe(403);

    // Restricted Branch 1 Accountant CANNOT approve Branch 2 transfer -> 403
    const restrictedCrossBranch = await accountantTransfersReviewPost(
      makeReq(
        'http://localhost/api/accountant/transfers/review',
        'POST',
        { submissionId: transferA2Id, action: 'approve' },
        restrictedBranch1AccountantCookie
      )
    );
    expect(restrictedCrossBranch.status).toBe(403);

    // Restricted Branch 1 Accountant CAN approve Branch 1 transfer -> 200
    const restrictedOwnApprove = await accountantTransfersReviewPost(
      makeReq(
        'http://localhost/api/accountant/transfers/review',
        'POST',
        { submissionId: transferA1Id, action: 'approve', reviewNotes: 'Verified GTB alert' },
        restrictedBranch1AccountantCookie
      )
    );
    expect(restrictedOwnApprove.status).toBe(200);
    expect((await restrictedOwnApprove.json()).paid).toBe(true);

    // Concurrent duplicate approval race on transferRaceId: strictly 1 wins (200) and 1 is blocked (409)
    const [race1, race2] = await Promise.all([
      accountantTransfersReviewPost(
        makeReq(
          'http://localhost/api/accountant/transfers/review',
          'POST',
          { submissionId: transferRaceId, action: 'approve', reviewNotes: 'Worker 1' },
          centralAccountantCookie
        )
      ),
      accountantTransfersReviewPost(
        makeReq(
          'http://localhost/api/accountant/transfers/review',
          'POST',
          { submissionId: transferRaceId, action: 'approve', reviewNotes: 'Worker 2' },
          centralAccountantCookie
        )
      ),
    ]);
    const raceStatuses = [race1.status, race2.status].sort();
    expect(raceStatuses).toEqual([200, 409]);

    const raceSub = (await db
      .prepare(`SELECT folio_id FROM bank_transfer_submissions WHERE id = ?`)
      .get(transferRaceId)) as { folio_id: string };
    const racePayments = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE folio_id = ? AND status = 'completed'`)
      .get(raceSub.folio_id)) as { cnt: number };
    expect(racePayments.cnt).toBe(1);

    // Tampered bank_transfer_submission pointing to Business B's folio is rejected (403 FORBIDDEN_TENANT)
    const tamperedId = newId('bts');
    await db
      .prepare(
        `INSERT INTO bank_transfer_submissions
         (id, submission_ref, business_id, branch_id, bank_account_id, folio_id, customer_name, expected_amount, transfer_reference, status)
         VALUES (?, 'TRF-TAMPER', ?, ?, ?, ?, 'Tamper', 5000, 'NIP-TAMPER', 'awaiting_verification')`
      )
      .run(tamperedId, bizAId, branchA1Id, bankA1Id, folioBPaidId);
    const tamperRes = await accountantTransfersReviewPost(
      makeReq(
        'http://localhost/api/accountant/transfers/review',
        'POST',
        { submissionId: tamperedId, action: 'approve' },
        centralAccountantCookie
      )
    );
    expect(tamperRes.status).toBe(403);

    // Authorized Central Accountant CAN approve Branch 2 transfer -> 200
    const centralB2Approve = await accountantTransfersReviewPost(
      makeReq(
        'http://localhost/api/accountant/transfers/review',
        'POST',
        { submissionId: transferA2Id, action: 'approve', reviewNotes: 'Verified Zenith Maitama alert' },
        centralAccountantCookie
      )
    );
    expect(centralB2Approve.status).toBe(200);
    expect((await centralB2Approve.json()).status).toBe('verified_paid');
  });
});
