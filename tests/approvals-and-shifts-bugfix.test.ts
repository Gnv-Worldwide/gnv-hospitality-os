import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hos-approvals-shifts-fix-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'approvals-shifts-bugfix-secret-32chars!';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import {
  enrichAndSortEmployeeShifts,
  enrichShiftScheduleRow,
  formatLagosDate,
  getNowInTimezone,
} from '@/lib/domain/hr-shifts';

import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as staffApprovalsGet, POST as staffApprovalsPost } from '@/app/api/staff/approvals/route';
import { POST as managerApprovalsPost } from '@/app/api/manager/approvals/route';
import { GET as managerHrGet, POST as managerHrPost, PATCH as managerHrPatch } from '@/app/api/manager/hr/route';
import { GET as staffHrGet } from '@/app/api/staff/hr/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('HOSPITALITY OS — Bug 1 (Management Approval Dropdown) & Bug 2 (Staff Shift Visibility)', () => {
  let bizAId = '';
  let branchAId = '';
  let branchA2Id = '';
  let barDeptAId = '';
  let kitchenDeptAId = '';
  let deptA2Id = '';

  let bizBId = '';
  let branchBId = '';
  let barDeptBId = '';

  let ceoACookie = '';
  let mgrACookie = '';
  let barStaffCookie = '';
  let kitchenStaffCookie = '';
  let terminatedStaffCookie = '';

  let barStaffEmpId = '';
  let kitchenStaffEmpId = '';
  let terminatedStaffEmpId = '';
  let barStaffUserId = '';
  let kitchenStaffUserId = '';

  let barProductId = '';
  let kitchenProductId = '';
  let inactiveBarProductId = '';
  let branchA2ProductId = '';
  let foreignProductId = '';

  let paidOrderId = '';
  let unpaidOrderId = '';
  let cancelledOrderId = '';
  let foreignOrderId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const regA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Eko Royale Hospitality',
        category: 'Hotels',
        address: '12 Adeola Odeku',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        phone: '+2348090001001',
        businessEmail: 'ceo@ekoroyale.test',
        ownerName: 'Chief Eko',
        ownerEmail: 'ceo@ekoroyale.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1986-07-12',
      })
    );
    expect(regA.status).toBe(201);
    const aJson = await regA.json();
    bizAId = aJson.business.id;
    branchAId = aJson.business.primaryBranchId;

    const regB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Abuja Crest Suites',
        category: 'Hotels',
        address: '45 Maitama Way',
        city: 'Abuja',
        state: 'FCT',
        country: 'Nigeria',
        phone: '+2348090001002',
        businessEmail: 'ceo@abujacrest.test',
        ownerName: 'Chief Crest',
        ownerEmail: 'ceo@abujacrest.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1984-03-22',
      })
    );
    expect(regB.status).toBe(201);
    const bJson = await regB.json();
    bizBId = bJson.business.id;
    branchBId = bJson.business.primaryBranchId;

    await db.prepare(`UPDATE users SET email_verified = 1`).run();
    await db.prepare(`UPDATE subscriptions SET status = 'active' WHERE business_id IN (?, ?)`).run(bizAId, bizBId);

    const ceoLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@ekoroyale.test',
        password: 'Password123!',
      })
    );
    ceoACookie = ceoLogin.cookies.get(SESSION_COOKIE_NAME)!.value;

    const deptsA = (await db.prepare(`SELECT id, type FROM departments WHERE business_id = ?`).all(bizAId)) as Array<{
      id: string;
      type: string;
    }>;
    barDeptAId = deptsA.find((d) => d.type === 'bar')!.id;
    kitchenDeptAId = deptsA.find((d) => d.type === 'kitchen')!.id;

    // Second branch in Business A to test cross-branch isolation
    branchA2Id = newId('br');
    deptA2Id = newId('dept');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, timezone, is_active, status)
         VALUES (?, ?, 'Ikoyi Annex', 'IKY', '5 Bourdillon Rd', 'Lagos', 'Lagos', 'Nigeria', 'Africa/Lagos', 1, 'active')`
      )
      .run(branchA2Id, bizAId);
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Annex Bar', 'bar')`)
      .run(deptA2Id, bizAId, branchA2Id);

    const deptsB = (await db.prepare(`SELECT id, type FROM departments WHERE business_id = ?`).all(bizBId)) as Array<{
      id: string;
      type: string;
    }>;
    barDeptBId = deptsB.find((d) => d.type === 'bar')!.id;

    const pwHash = hashPassword('StaffPass123!');
    const seedStaff = async (opts: {
      bizId: string;
      branchId: string;
      deptId: string | null;
      email: string;
      name: string;
      role: keyof typeof ROLE_DEFAULT_PERMISSIONS;
      code: string;
      status?: 'active' | 'terminated';
    }) => {
      const uid = newId('usr');
      const empId = newId('emp');
      await db
        .prepare(
          `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, must_change_password)
           VALUES (?, ?, '+2348091112222', ?, ?, 'staff', 1, 0)`
        )
        .run(uid, opts.email, pwHash, opts.name);
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          empId,
          uid,
          opts.bizId,
          opts.branchId,
          opts.deptId,
          opts.role,
          opts.code,
          JSON.stringify(ROLE_DEFAULT_PERMISSIONS[opts.role]),
          opts.status || 'active'
        );
      let cookie = '';
      if ((opts.status || 'active') === 'active') {
        const l = await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', { email: opts.email, password: 'StaffPass123!' })
        );
        cookie = l.cookies.get(SESSION_COOKIE_NAME)!.value;
      }
      return { uid, empId, cookie };
    };

    const mgr = await seedStaff({
      bizId: bizAId,
      branchId: branchAId,
      deptId: null,
      email: 'gm@ekoroyale.test',
      name: 'Ada Manager',
      role: 'manager',
      code: 'ER-GM',
    });
    mgrACookie = mgr.cookie;

    const barStaff = await seedStaff({
      bizId: bizAId,
      branchId: branchAId,
      deptId: barDeptAId,
      email: 'bartender@ekoroyale.test',
      name: 'Tunde Bartender',
      role: 'bar',
      code: 'ER-BAR1',
    });
    barStaffCookie = barStaff.cookie;
    barStaffEmpId = barStaff.empId;
    barStaffUserId = barStaff.uid;

    const kitchenStaff = await seedStaff({
      bizId: bizAId,
      branchId: branchAId,
      deptId: kitchenDeptAId,
      email: 'chef@ekoroyale.test',
      name: 'Ngozi Chef',
      role: 'kitchen',
      code: 'ER-KIT1',
    });
    kitchenStaffCookie = kitchenStaff.cookie;
    kitchenStaffEmpId = kitchenStaff.empId;
    kitchenStaffUserId = kitchenStaff.uid;

    const inactive = await seedStaff({
      bizId: bizAId,
      branchId: branchAId,
      deptId: barDeptAId,
      email: 'exstaff@ekoroyale.test',
      name: 'Former Staff',
      role: 'waiter',
      code: 'ER-OLD',
      status: 'terminated',
    });
    terminatedStaffCookie = inactive.cookie;
    terminatedStaffEmpId = inactive.empId;
    void terminatedStaffCookie;

    // Seed products across depts, branches, and tenants
    barProductId = newId('prod');
    kitchenProductId = newId('prod');
    inactiveBarProductId = newId('prod');
    branchA2ProductId = newId('prod');
    foreignProductId = newId('prod');

    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, selling_price, current_qty, is_active)
         VALUES (?, ?, ?, ?, 'Hennessy VSOP', 'HVS-01', 'beverage', 'bottle', 45000, 12, 1)`
      )
      .run(barProductId, bizAId, branchAId, barDeptAId);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, selling_price, current_qty, is_active)
         VALUES (?, ?, ?, ?, 'Retired Cocktail', 'RET-01', 'beverage', 'glass', 5000, 0, 0)`
      )
      .run(inactiveBarProductId, bizAId, branchAId, barDeptAId);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, selling_price, current_qty, is_active)
         VALUES (?, ?, ?, ?, 'Jollof Rice Plate', 'JOL-01', 'prepared_food', 'plate', 6500, 20, 1)`
      )
      .run(kitchenProductId, bizAId, branchAId, kitchenDeptAId);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, selling_price, current_qty, is_active)
         VALUES (?, ?, ?, ?, 'Ikoyi Champagne', 'IKY-01', 'beverage', 'bottle', 95000, 5, 1)`
      )
      .run(branchA2ProductId, bizAId, branchA2Id, deptA2Id);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, selling_price, current_qty, is_active)
         VALUES (?, ?, ?, ?, 'Abuja Beer', 'ABJ-01', 'beverage', 'bottle', 2500, 30, 1)`
      )
      .run(foreignProductId, bizBId, branchBId, barDeptBId);

    // Seed orders (paid, unpaid, cancelled, and foreign tenant)
    paidOrderId = newId('ord');
    unpaidOrderId = newId('ord');
    cancelledOrderId = newId('ord');
    foreignOrderId = newId('ord');

    await db
      .prepare(
        `INSERT INTO orders (id, order_ref, business_id, branch_id, customer_name, order_type, subtotal, total_amount, amount_paid, payment_status, status)
         VALUES (?, 'ORD-PAID-001', ?, ?, 'Guest Chidi', 'dine_in', 45000, 45000, 45000, 'paid', 'completed')`
      )
      .run(paidOrderId, bizAId, branchAId);
    await db
      .prepare(
        `INSERT INTO department_orders (id, order_id, business_id, branch_id, department_id, status, subtotal)
         VALUES (?, ?, ?, ?, ?, 'completed', 45000)`
      )
      .run(newId('do'), paidOrderId, bizAId, branchAId, barDeptAId);

    await db
      .prepare(
        `INSERT INTO orders (id, order_ref, business_id, branch_id, customer_name, order_type, subtotal, total_amount, amount_paid, payment_status, status)
         VALUES (?, 'ORD-UNPAID-002', ?, ?, 'Guest Bola', 'dine_in', 15000, 15000, 0, 'unpaid', 'received')`
      )
      .run(unpaidOrderId, bizAId, branchAId);
    await db
      .prepare(
        `INSERT INTO department_orders (id, order_id, business_id, branch_id, department_id, status, subtotal)
         VALUES (?, ?, ?, ?, ?, 'received', 15000)`
      )
      .run(newId('do'), unpaidOrderId, bizAId, branchAId, barDeptAId);

    await db
      .prepare(
        `INSERT INTO orders (id, order_ref, business_id, branch_id, customer_name, order_type, subtotal, total_amount, amount_paid, payment_status, status)
         VALUES (?, 'ORD-CANC-003', ?, ?, 'Guest Kemi', 'dine_in', 12000, 12000, 12000, 'refunded', 'cancelled')`
      )
      .run(cancelledOrderId, bizAId, branchAId);
    await db
      .prepare(
        `INSERT INTO department_orders (id, order_id, business_id, branch_id, department_id, status, subtotal)
         VALUES (?, ?, ?, ?, ?, 'cancelled', 12000)`
      )
      .run(newId('do'), cancelledOrderId, bizAId, branchAId, barDeptAId);

    await db
      .prepare(
        `INSERT INTO orders (id, order_ref, business_id, branch_id, customer_name, order_type, subtotal, total_amount, amount_paid, payment_status, status)
         VALUES (?, 'ORD-FOREIGN-004', ?, ?, 'Foreign Guest', 'dine_in', 20000, 20000, 20000, 'paid', 'completed')`
      )
      .run(foreignOrderId, bizBId, branchBId);
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore temp db cleanup error
    }
  });

  // =========================================================================
  // BUG 1: MANAGEMENT APPROVAL TARGET DROPDOWN & targetEntityId SUBMISSION
  // =========================================================================
  it('Bug 1A: GET /api/staff/approvals loads category-scoped target records without cross-branch or tenant leakage', async () => {
    const res = await staffApprovalsGet(
      makeJsonReq(`http://localhost/api/staff/approvals?departmentId=${barDeptAId}`, 'GET', undefined, barStaffCookie)
    );
    expect(res.status).toBe(200);
    const json = await res.json();

    const prodIds = (json.targets.products as Array<{ id: string }>).map((p) => p.id);
    expect(prodIds).toContain(barProductId);
    expect(prodIds).not.toContain(inactiveBarProductId);
    expect(prodIds).not.toContain(kitchenProductId);
    expect(prodIds).not.toContain(branchA2ProductId);
    expect(prodIds).not.toContain(foreignProductId);

    const refundIds = (json.targets.refundOrders as Array<{ id: string }>).map((o) => o.id);
    expect(refundIds).toContain(paidOrderId);
    expect(refundIds).not.toContain(unpaidOrderId);
    expect(refundIds).not.toContain(cancelledOrderId);
    expect(refundIds).not.toContain(foreignOrderId);

    const reversalIds = (json.targets.reversalOrders as Array<{ id: string }>).map((o) => o.id);
    expect(reversalIds).toContain(paidOrderId);
    expect(reversalIds).toContain(unpaidOrderId);
    expect(reversalIds).not.toContain(cancelledOrderId);
    expect(reversalIds).not.toContain(foreignOrderId);
  });

  it('Bug 1B: POST /api/staff/approvals rejects missing targetEntityId and accepts valid targetEntityId across all 4 categories', async () => {
    // Missing targetEntityId -> 400 clear validation message
    const missingRes = await staffApprovalsPost(
      makeJsonReq(
        'http://localhost/api/staff/approvals',
        'POST',
        {
          departmentId: barDeptAId,
          requestType: 'price_change',
          entityType: 'product',
          targetEntityId: '',
          payload: { newSellingPrice: 48000 },
          reason: 'Updated supplier tariff',
        },
        barStaffCookie
      )
    );
    expect(missingRes.status).toBe(400);
    const missingJson = await missingRes.json();
    expect(missingJson.error.toLowerCase()).toContain('entityid is required');

    // Cross-department product rejected (403)
    const crossDeptRes = await staffApprovalsPost(
      makeJsonReq(
        'http://localhost/api/staff/approvals',
        'POST',
        {
          departmentId: barDeptAId,
          requestType: 'inventory_adjustment',
          targetEntityId: kitchenProductId,
          payload: { quantityDelta: -2 },
          reason: 'Cross dept probe',
        },
        barStaffCookie
      )
    );
    expect(crossDeptRes.status).toBe(403);

    // Cross-tenant target rejected (404)
    const crossBizRes = await staffApprovalsPost(
      makeJsonReq(
        'http://localhost/api/staff/approvals',
        'POST',
        {
          departmentId: barDeptAId,
          requestType: 'refund',
          targetEntityId: foreignOrderId,
          payload: { amount: 1000, paymentMethod: 'cash' },
          reason: 'Cross tenant probe',
        },
        barStaffCookie
      )
    );
    expect(crossBizRes.status).toBe(404);

    // 1) Stock adjustment using targetEntityId -> 201 & executable by Manager
    const invReqRes = await staffApprovalsPost(
      makeJsonReq(
        'http://localhost/api/staff/approvals',
        'POST',
        {
          departmentId: barDeptAId,
          requestType: 'inventory_adjustment',
          targetEntityId: barProductId,
          payload: { quantityDelta: -2 },
          reason: 'Broken seals during stock count',
        },
        barStaffCookie
      )
    );
    expect(invReqRes.status).toBe(201);
    const invReqJson = await invReqRes.json();
    expect(invReqJson.targetEntityId).toBe(barProductId);

    const mgrApproveInv = await managerApprovalsPost(
      makeJsonReq(
        'http://localhost/api/manager/approvals',
        'POST',
        { requestId: invReqJson.id, decision: 'approved', reviewNotes: 'Verified' },
        mgrACookie
      )
    );
    expect(mgrApproveInv.status).toBe(200);

    // 2) Price change using targetEntityId -> 201 & executable by Manager
    const priceReqRes = await staffApprovalsPost(
      makeJsonReq(
        'http://localhost/api/staff/approvals',
        'POST',
        {
          departmentId: barDeptAId,
          requestType: 'price_change',
          targetEntityId: barProductId,
          payload: { newSellingPrice: 49500 },
          reason: 'December vintage uplift',
        },
        barStaffCookie
      )
    );
    expect(priceReqRes.status).toBe(201);
    const priceReqJson = await priceReqRes.json();
    const mgrApprovePrice = await managerApprovalsPost(
      makeJsonReq(
        'http://localhost/api/manager/approvals',
        'POST',
        { requestId: priceReqJson.id, decision: 'approved', reviewNotes: 'Price approved' },
        mgrACookie
      )
    );
    expect(mgrApprovePrice.status).toBe(200);

    // 3) Customer refund overpaid rejected (400), valid refund using targetEntityId -> 201 & executable
    const overRefundRes = await staffApprovalsPost(
      makeJsonReq(
        'http://localhost/api/staff/approvals',
        'POST',
        {
          departmentId: barDeptAId,
          requestType: 'refund',
          targetEntityId: paidOrderId,
          payload: { amount: 90000, paymentMethod: 'cash' },
          reason: 'Overpaid refund probe',
        },
        barStaffCookie
      )
    );
    expect(overRefundRes.status).toBe(400);

    const refundReqRes = await staffApprovalsPost(
      makeJsonReq(
        'http://localhost/api/staff/approvals',
        'POST',
        {
          departmentId: barDeptAId,
          requestType: 'refund',
          targetEntityId: paidOrderId,
          payload: { amount: 5000, paymentMethod: 'cash', departmentId: barDeptAId },
          reason: 'Spilled drink gesture refund',
        },
        barStaffCookie
      )
    );
    expect(refundReqRes.status).toBe(201);
    const refundReqJson = await refundReqRes.json();
    const mgrApproveRefund = await managerApprovalsPost(
      makeJsonReq(
        'http://localhost/api/manager/approvals',
        'POST',
        { requestId: refundReqJson.id, decision: 'approved', reviewNotes: 'Refund approved' },
        mgrACookie
      )
    );
    expect(mgrApproveRefund.status).toBe(200);

    // 4) Sale reversal using targetEntityId -> 201 & executable
    const reversalReqRes = await staffApprovalsPost(
      makeJsonReq(
        'http://localhost/api/staff/approvals',
        'POST',
        {
          departmentId: barDeptAId,
          requestType: 'sale_reversal',
          targetEntityId: unpaidOrderId,
          payload: { departmentId: barDeptAId },
          reason: 'Duplicate POS ticket keyed',
        },
        barStaffCookie
      )
    );
    expect(reversalReqRes.status).toBe(201);
    const revReqJson = await reversalReqRes.json();
    const mgrApproveRev = await managerApprovalsPost(
      makeJsonReq(
        'http://localhost/api/manager/approvals',
        'POST',
        { requestId: revReqJson.id, decision: 'approved', reviewNotes: 'Reversal approved' },
        mgrACookie
      )
    );
    expect(mgrApproveRev.status).toBe(200);

    // Verify CEO cannot submit operational staff approval requests directly
    const ceoBlocked = await staffApprovalsPost(
      makeJsonReq(
        'http://localhost/api/staff/approvals',
        'POST',
        {
          departmentId: barDeptAId,
          requestType: 'price_change',
          targetEntityId: barProductId,
          payload: { newSellingPrice: 40000 },
          reason: 'CEO direct check',
        },
        ceoACookie
      )
    );
    expect(ceoBlocked.status).toBe(403);
  });

  // =========================================================================
  // BUG 2: STAFF SHIFT ASSIGNMENT VISIBILITY, AFRICA/LAGOS TZ & ISOLATION
  // =========================================================================
  it('Bug 2A: Africa/Lagos timezone status evaluation classifies active, overnight active, upcoming, completed, and cancelled shifts accurately', () => {
    const refNow = new Date('2026-12-31T10:30:00Z'); // 11:30 Africa/Lagos (WAT)
    const clock = getNowInTimezone('Africa/Lagos', refNow);
    expect(clock.localDate).toBe('2026-12-31');
    expect(clock.localHHmm).toBe('11:30');

    const enriched = enrichAndSortEmployeeShifts(
      [
        {
          id: 's_upcoming',
          shift_date: '2026-12-31',
          start_time: '15:00',
          end_time: '22:00',
          branch_timezone: 'Africa/Lagos',
          notes: 'Evening shift',
        },
        {
          id: 's_active_overnight',
          shift_date: '2026-12-30',
          start_time: '22:00',
          end_time: '12:00',
          branch_timezone: 'Africa/Lagos',
          notes: 'Overnight coverage',
        },
        {
          id: 's_completed',
          shift_date: '2026-12-31',
          start_time: '06:00',
          end_time: '10:30',
          branch_timezone: 'Africa/Lagos',
          notes: 'Early morning',
        },
        {
          id: 's_cancelled',
          shift_date: '2026-12-31',
          start_time: '12:00',
          end_time: '20:00',
          branch_timezone: 'Africa/Lagos',
          notes: '[[CANCELLED|2026-12-31T08:00:00Z|Ada Manager|Roster change]] Original note',
        },
      ],
      refNow
    );

    expect(enriched.map((s) => [s.id, s.shiftStatus])).toEqual([
      ['s_active_overnight', 'active'],
      ['s_upcoming', 'upcoming'],
      ['s_completed', 'completed'],
      ['s_cancelled', 'cancelled'],
    ]);
    expect(enriched[3].cleanNotes).toBe('Original note');
    expect(enriched[3].cancellationReason).toBe('Roster change');

    const directActive = enrichShiftScheduleRow(
      {
        id: 's_day_active',
        shift_date: '2026-12-31',
        start_time: '09:00',
        end_time: '18:00',
        branch_timezone: 'Africa/Lagos',
        notes: 'VIP Bar',
      },
      refNow
    );
    expect(directActive.shiftStatus).toBe('active');
    expect(directActive.isActiveNow).toBe(true);
  });

  it('Bug 2B: Manager shift assignments appear on the right staff dashboard, prevent duplicates, enforce privacy, and reflect updates/cancellations', async () => {
    const todayLagos = formatLagosDate(new Date());
    const futureDate = '2027-02-15';

    // CEO cannot bypass manager operational restriction to assign shifts directly
    const ceoShiftBlocked = await managerHrPost(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'POST',
        { kind: 'shift_schedule', employeeId: barStaffEmpId, shiftDate: futureDate, startTime: '08:00', endTime: '17:00' },
        ceoACookie
      )
    );
    expect(ceoShiftBlocked.status).toBe(403);

    // Manager cannot assign shift to terminated staff member
    const terminatedBlocked = await managerHrPost(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'POST',
        {
          kind: 'shift_schedule',
          employeeId: terminatedStaffEmpId,
          shiftDate: futureDate,
          startTime: '08:00',
          endTime: '17:00',
        },
        mgrACookie
      )
    );
    expect(terminatedBlocked.status).toBe(409);

    // Assign upcoming shift to Bartender (barStaffEmpId)
    const createRes = await managerHrPost(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'POST',
        {
          kind: 'shift_schedule',
          employeeId: barStaffEmpId,
          departmentId: barDeptAId,
          shiftDate: futureDate,
          startTime: '09:00',
          endTime: '18:00',
          notes: 'Cocktail bar station 1',
        },
        mgrACookie
      )
    );
    expect(createRes.status).toBe(201);
    const createdJson = await createRes.json();
    const shiftId = createdJson.id as string;

    // Assign same-day active/today shift (00:00-23:59 Africa/Lagos -> always active now!)
    const activeCreateRes = await managerHrPost(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'POST',
        {
          kind: 'shift_schedule',
          employeeId: barStaffEmpId,
          departmentId: barDeptAId,
          shiftDate: todayLagos,
          startTime: '00:00',
          endTime: '23:59',
          notes: 'Live floor shift',
        },
        mgrACookie
      )
    );
    expect(activeCreateRes.status).toBe(201);

    // Duplicate / overlapping shift rejected with 409 Conflict
    const dupRes = await managerHrPost(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'POST',
        {
          kind: 'shift_schedule',
          employeeId: barStaffEmpId,
          departmentId: barDeptAId,
          shiftDate: futureDate,
          startTime: '12:00',
          endTime: '20:00',
        },
        mgrACookie
      )
    );
    expect(dupRes.status).toBe(409);
    const dupJson = await dupRes.json();
    expect(dupJson.code).toBe('DUPLICATE_SHIFT_ASSIGNMENT');

    // Bartender retrieves own shifts -> sees BOTH active + upcoming shifts with department, branch & Africa/Lagos TZ
    const barHrRes = await staffHrGet(
      makeJsonReq(
        `http://localhost/api/staff/hr?employeeId=${kitchenStaffEmpId}`,
        'GET',
        undefined,
        barStaffCookie
      )
    );
    expect(barHrRes.status).toBe(200);
    const barHrJson = await barHrRes.json();
    expect(barHrJson.schedules.length).toBe(2);
    expect(barHrJson.schedules.every((s: { employee_id: string }) => s.employee_id === barStaffEmpId)).toBe(true);
    const upcomingRow = barHrJson.schedules.find((s: { id: string }) => s.id === shiftId);
    expect(upcomingRow).toBeTruthy();
    expect(upcomingRow.shiftStatus).toBe('upcoming');
    expect(upcomingRow.start_time).toBe('09:00');
    expect(upcomingRow.end_time).toBe('18:00');
    expect(upcomingRow.department_name).toBeTruthy();
    expect(upcomingRow.branch_name).toBeTruthy();
    expect(upcomingRow.timezone).toBe('Africa/Lagos');
    expect(barHrJson.summary.activeCount).toBe(1);
    expect(barHrJson.summary.upcomingCount).toBe(1);

    // Kitchen chef CANNOT see Bartender's private shifts (even when trying ?employeeId=)
    const kitchenHrRes = await staffHrGet(
      makeJsonReq(
        `http://localhost/api/staff/hr?employeeId=${barStaffEmpId}`,
        'GET',
        undefined,
        kitchenStaffCookie
      )
    );
    expect(kitchenHrRes.status).toBe(200);
    const kitchenHrJson = await kitchenHrRes.json();
    expect(kitchenHrJson.schedules).toHaveLength(0);

    // Employee received notification linked to /staff
    const db = await getDb();
    const notif = (await db
      .prepare(`SELECT title, link_url FROM notifications WHERE recipient_user_id = ? AND category = 'shift_assigned' ORDER BY created_at DESC LIMIT 1`)
      .get(barStaffUserId)) as { title: string; link_url: string } | undefined;
    expect(notif?.title).toBe('New Shift Assigned');
    expect(notif?.link_url).toBe('/staff');
    void kitchenStaffUserId;

    // Manager updates shift time -> reflected on staff dashboard
    const updateRes = await managerHrPatch(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'PATCH',
        {
          kind: 'update_shift_schedule',
          shiftId,
          shiftDate: futureDate,
          startTime: '10:00',
          endTime: '19:00',
          notes: 'Updated cocktail opening',
        },
        mgrACookie
      )
    );
    expect(updateRes.status).toBe(200);

    const afterUpdateHr = await (
      await staffHrGet(makeJsonReq('http://localhost/api/staff/hr', 'GET', undefined, barStaffCookie))
    ).json();
    const updatedShift = afterUpdateHr.schedules.find((s: { id: string }) => s.id === shiftId);
    expect(updatedShift.start_time).toBe('10:00');
    expect(updatedShift.end_time).toBe('19:00');
    expect(updatedShift.cleanNotes).toBe('Updated cocktail opening');

    // Manager HR workspace returns active departments alongside schedules
    const mgrHrJson = await (
      await managerHrGet(makeJsonReq('http://localhost/api/manager/hr', 'GET', undefined, mgrACookie))
    ).json();
    expect(Array.isArray(mgrHrJson.departments)).toBe(true);
    expect(mgrHrJson.schedules.some((s: { id: string }) => s.id === shiftId)).toBe(true);

    // Manager cancels shift -> reflected as cancelled AND frees time slot for replacement
    const cancelRes = await managerHrPatch(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'PATCH',
        { kind: 'cancel_shift_schedule', shiftId, reason: 'Private event buyout' },
        mgrACookie
      )
    );
    expect(cancelRes.status).toBe(200);

    const afterCancelHr = await (
      await staffHrGet(makeJsonReq('http://localhost/api/staff/hr', 'GET', undefined, barStaffCookie))
    ).json();
    const cancelledShift = afterCancelHr.schedules.find((s: { id: string }) => s.id === shiftId);
    expect(cancelledShift.shiftStatus).toBe('cancelled');
    expect(cancelledShift.cancellationReason).toBe('Private event buyout');
    expect(afterCancelHr.summary.cancelledCount).toBe(1);

    // Cancelled slot can now be reassigned cleanly without triggering duplicate conflict
    const replaceRes = await managerHrPost(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'POST',
        {
          kind: 'shift_schedule',
          employeeId: barStaffEmpId,
          departmentId: barDeptAId,
          shiftDate: futureDate,
          startTime: '10:00',
          endTime: '19:00',
          notes: 'Private buyout coverage',
        },
        mgrACookie
      )
    );
    expect(replaceRes.status).toBe(201);
  });
});
