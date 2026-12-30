import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NextRequest } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-os-test-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'test-secret-for-vitest-suite';

import { closeDbForTest, getDb, newId, withTransaction } from '@/lib/db/client';
import { createAndRouteOrder, updateDepartmentOrderStatus, processOrderPaymentOrRefund } from '@/lib/domain/orders';
import { createReservation, performReservationAction } from '@/lib/domain/reservations';
import { closeShift, getOrCreateOpenShift, runAutoShiftClosingSweep } from '@/lib/domain/shifts';
import { computeExecutiveMetrics } from '@/lib/domain/accounting';
import { recordStockMovement } from '@/lib/domain/inventory';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as registerCustomerRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as publicSearchRoute } from '@/app/api/public/businesses/route';
import { POST as staffInventoryRoute } from '@/app/api/staff/inventory/route';
import { GET as receptionRoute } from '@/app/api/staff/reception/route';
import { POST as syncBatchRoute } from '@/app/api/sync/batch/route';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';

function makeJsonRequest(url: string, method: string, body?: unknown, cookie?: string): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('HOSPITALITY OS — Full 27-Scenario & Financial/Inventory Test Suite', () => {
  let biz1Id = '';
  let biz1Slug = '';
  let branch1Id = '';
  let deptReceptionId = '';
  let deptKitchenId = '';
  let deptBarId = '';
  let ceo1Cookie = '';
  let recepCookie = '';
  let kitchenCookie = '';
  let barCookie = '';
  let recepUserId = '';
  let kitchenUserId = '';
  let barUserId = '';
  let customerId = '';
  let customerUserId = '';
  let room101Id = '';
  let ingRiceId = '';
  let mealJollofId = '';
  let drinkHennessyId = '';

  let biz2Id = '';
  let ceo2Cookie = '';

  beforeAll(async () => {
    await getDb();
  });

  afterAll(async () => {
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.unlinkSync(TEST_DB_PATH);
    }
  });

  it('1. Registers Business 1 & Business 2 independently via API', async () => {
    const res1 = await registerBusinessRoute(
      makeJsonRequest('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Emerald Crest Hotel',
        category: 'Hotels',
        address: '10 Marina Road',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        currency: 'NGN',
        taxRate: 7.5,
        serviceChargeRate: 5.0,
        defaultClosingTime: '00:00',
        ownerName: 'Chief Ade',
        ownerEmail: 'ceo@emerald.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(res1.status).toBe(201);
    const data1 = await res1.json();
    biz1Id = data1.business.id;
    biz1Slug = data1.business.slug;
    branch1Id = data1.business.primaryBranchId;
    ceo1Cookie = res1.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(ceo1Cookie).toBeTruthy();

    // Register second isolated business
    const res2 = await registerBusinessRoute(
      makeJsonRequest('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Sapphire Lounge Abuja',
        category: 'Lounges',
        address: '45 Wuse II',
        city: 'Abuja',
        state: 'FCT',
        country: 'Nigeria',
        ownerName: 'Kemi Bello',
        ownerEmail: 'ceo@sapphire.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(res2.status).toBe(201);
    const data2 = await res2.json();
    biz2Id = data2.business.id;
    ceo2Cookie = res2.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  it('2-5. Verifies starter departments & creates Reception, Kitchen, and Bar staff accounts', async () => {
    const db = await getDb();
    const depts = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ?`)
      .all(biz1Id)) as Array<{ id: string; type: string }>;

    deptReceptionId = depts.find((d) => d.type === 'reception')!.id;
    deptKitchenId = depts.find((d) => d.type === 'kitchen')!.id;
    deptBarId = depts.find((d) => d.type === 'bar')!.id;
    expect(deptReceptionId).toBeTruthy();
    expect(deptKitchenId).toBeTruthy();
    expect(deptBarId).toBeTruthy();

    const createStaff = async (email: string, name: string, role: keyof typeof ROLE_DEFAULT_PERMISSIONS, deptId: string) => {
      const uid = newId('usr');
      await db
        .prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES (?, ?, ?, ?, 'staff')`)
        .run(uid, email, hashPassword('StaffPass123!'), name);
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(newId('emp'), uid, biz1Id, branch1Id, deptId, role, `EMP-${uid.slice(-4)}`, JSON.stringify(ROLE_DEFAULT_PERMISSIONS[role]));
      return uid;
    };

    recepUserId = await createStaff('rec@emerald.test', 'Rita Reception', 'receptionist', deptReceptionId);
    kitchenUserId = await createStaff('kit@emerald.test', 'Ken Kitchen', 'kitchen', deptKitchenId);
    barUserId = await createStaff('bar@emerald.test', 'Ben Bar', 'bar', deptBarId);
  });

  it('3b-5b. Authenticates Reception, Kitchen, and Bar staff individually', async () => {
    const login = async (email: string) => {
      const res = await loginRoute(
        makeJsonRequest('http://localhost/api/auth/login', 'POST', {
          email,
          password: 'StaffPass123!',
          portal: 'staff',
        })
      );
      expect(res.status).toBe(200);
      return res.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    };

    recepCookie = await login('rec@emerald.test');
    kitchenCookie = await login('kit@emerald.test');
    barCookie = await login('bar@emerald.test');
    expect(recepCookie).toBeTruthy();
    expect(kitchenCookie).toBeTruthy();
    expect(barCookie).toBeTruthy();
  });

  it('6-7. Customer registers and searches for registered hotel in business directory', async () => {
    const custRes = await registerCustomerRoute(
      makeJsonRequest('http://localhost/api/auth/register', 'POST', {
        fullName: 'Adaeze Customer',
        email: 'ada@guest.test',
        phone: '+2348012345678',
        password: 'GuestPass123!',
      })
    );
    expect(custRes.status).toBe(201);
    const custJson = await custRes.json();
    customerId = custJson.user.customerId;
    customerUserId = custJson.user.id;

    const searchRes = await publicSearchRoute(
      new NextRequest('http://localhost/api/public/businesses?q=Emerald&location=Lagos')
    );
    const searchJson = await searchRes.json();
    expect(searchJson.businesses.length).toBe(1);
    expect(searchJson.businesses[0].slug).toBe(biz1Slug);
  });

  it('8-9. Configures room, customer books room, double booking prevented, receptionist sees booking', async () => {
    const db = await getDb();
    const catId = newId('rcat');
    room101Id = newId('rm');
    await db
      .prepare(`INSERT INTO room_categories (id, business_id, branch_id, name, base_price) VALUES (?, ?, ?, 'Deluxe', 50000)`)
      .run(catId, biz1Id, branch1Id);
    await db
      .prepare(`INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status) VALUES (?, ?, ?, ?, '101', 50000, 'available')`)
      .run(room101Id, biz1Id, branch1Id, catId);

    const booking = await withTransaction((tx) =>
      createReservation(tx, {
        businessId: biz1Id,
        branchId: branch1Id,
        roomId: room101Id,
        customerId,
        customerUserId,
        guestName: 'Adaeze Customer',
        checkInDate: '2026-12-20',
        checkOutDate: '2026-12-22',
        depositAmount: 50000,
        paymentMethod: 'paystack',
        source: 'online',
        createdByUserId: customerUserId,
      })
    );
    expect(booking.nights).toBe(2);
    expect(booking.totalAmount).toBe(112500);
    expect(booking.balanceDue).toBe(62500);

    await expect(
      withTransaction((tx) =>
        createReservation(tx, {
          businessId: biz1Id,
          branchId: branch1Id,
          roomId: room101Id,
          guestName: 'Overlap Guest',
          checkInDate: '2026-12-21',
          checkOutDate: '2026-12-23',
        })
      )
    ).rejects.toThrow(/already booked/i);

    const recRes = await receptionRoute(
      makeJsonRequest('http://localhost/api/staff/reception', 'GET', undefined, recepCookie)
    );
    expect(recRes.status).toBe(200);
    const recJson = await recRes.json();
    expect(recJson.reservations.some((r: { booking_ref: string }) => r.booking_ref === booking.bookingRef)).toBe(true);

    await withTransaction((tx) =>
      performReservationAction(tx, {
        businessId: biz1Id,
        reservationId: booking.reservationId,
        action: 'check_in',
        actorUserId: recepUserId,
        actorName: 'Rita Reception',
      })
    );
    const co = await withTransaction((tx) =>
      performReservationAction(tx, {
        businessId: biz1Id,
        reservationId: booking.reservationId,
        action: 'check_out',
        actorUserId: recepUserId,
        actorName: 'Rita Reception',
        paymentAmount: 62500,
        paymentMethod: 'pos_card',
      })
    );
    expect(co.status).toBe('checked_out');
    expect(co.balanceDue).toBe(0);
  });

  it('10-15. Splits mixed food & drinks order to Kitchen & Bar, deducts recipe & fractional bar stock accurately', async () => {
    const db = await getDb();

    ingRiceId = newId('prd');
    mealJollofId = newId('prd');
    drinkHennessyId = newId('prd');

    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_available)
         VALUES (?, ?, ?, ?, 'Rice Stock', 'ING-R1', 'ingredient', 'kg', 2000, 0, 10, 10, 9.5, 0)`
      )
      .run(ingRiceId, biz1Id, branch1Id, deptKitchenId);

    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_recipe_item, is_available)
         VALUES (?, ?, ?, ?, 'Jollof Plate', 'KIT-J1', 'prepared_food', 'plate', 1000, 8000, 50, 50, 5, 1, 1)`
      )
      .run(mealJollofId, biz1Id, branch1Id, deptKitchenId);
    await db
      .prepare(`INSERT INTO recipes (id, business_id, product_id, ingredient_product_id, quantity_required, unit) VALUES (?, ?, ?, ?, 500, 'g')`)
      .run(newId('rcp'), biz1Id, mealJollofId, ingRiceId);

    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_fractional, bottle_volume_ml, serving_size_ml, open_bottle_remaining_ml, is_available)
         VALUES (?, ?, ?, ?, 'Hennessy Shot', 'BAR-H1', 'beverage', 'shot', 45000, 6000, 5, 5, 1, 1, 750, 50, 0, 1)`
      )
      .run(drinkHennessyId, biz1Id, branch1Id, deptBarId);

    const routed = await withTransaction((tx) =>
      createAndRouteOrder(tx, {
        businessId: biz1Id,
        branchId: branch1Id,
        customerId,
        customerUserId,
        customerName: 'Adaeze Customer',
        orderType: 'dine_in',
        tableOrRoomLabel: 'Table T2',
        items: [
          { productId: mealJollofId, quantity: 2 },
          { productId: drinkHennessyId, quantity: 3, servingUnit: 'shot' },
        ],
        payments: [{ method: 'cash', amount: 38250 }],
        createdByUserId: customerUserId,
      })
    );

    expect(routed.departmentOrders.length).toBe(2);
    expect(routed.totalAmount).toBe(38250);

    const kitDeptOrder = routed.departmentOrders.find((d) => d.departmentId === deptKitchenId)!;
    const barDeptOrder = routed.departmentOrders.find((d) => d.departmentId === deptBarId)!;
    expect(kitDeptOrder.subtotal).toBe(16000);
    expect(barDeptOrder.subtotal).toBe(18000);

    const statusRes = await withTransaction((tx) =>
      updateDepartmentOrderStatus(tx, {
        businessId: biz1Id,
        departmentOrderId: kitDeptOrder.id,
        newStatus: 'completed',
        actorUserId: kitchenUserId,
        actorName: 'Ken Kitchen',
      })
    );
    expect(statusRes.masterStatus).toBe('received');

    const riceAfter = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(ingRiceId)) as { current_qty: number };
    expect(riceAfter.current_qty).toBe(9);

    const henAfter = (await db
      .prepare(`SELECT current_qty, open_bottle_remaining_ml FROM products WHERE id = ?`)
      .get(drinkHennessyId)) as { current_qty: number; open_bottle_remaining_ml: number };
    expect(henAfter.current_qty).toBe(4);
    expect(henAfter.open_bottle_remaining_ml).toBe(600);

    const lowAlert = await db
      .prepare(`SELECT * FROM notifications WHERE business_id = ? AND category = 'low_stock'`)
      .get(biz1Id);
    expect(lowAlert).toBeTruthy();
  });

  it('18-20. Staff closes shift, generates permanent STAFF CLOSED report, CEO receives report', async () => {
    const db = await getDb();
    const shift = await getOrCreateOpenShift(db, {
      businessId: biz1Id,
      branchId: branch1Id,
      departmentId: deptKitchenId,
      openedByUserId: kitchenUserId,
    });

    const closed = await withTransaction((tx) =>
      closeShift(tx, {
        shiftId: shift.id,
        closeType: 'staff_closed',
        closedByUserId: kitchenUserId,
        closedByName: 'Ken Kitchen',
        declaredCash: 38250,
        physicalCounts: { [ingRiceId]: 8.5 },
      })
    );

    expect(closed.reportRef).toMatch(/^RPT-/);
    const reportRow = (await db
      .prepare(`SELECT * FROM daily_closing_reports WHERE id = ?`)
      .get(closed.reportId)) as Record<string, unknown>;
    expect(reportRow.close_type).toBe('staff_closed');
    expect(reportRow.is_locked).toBe(1);

    const lpAlert = await db
      .prepare(`SELECT * FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'stock_variance'`)
      .get(biz1Id);
    expect(lpAlert).toBeTruthy();

    const ceoNotif = await db
      .prepare(`SELECT * FROM notifications WHERE business_id = ? AND category = 'daily_report'`)
      .get(biz1Id);
    expect(ceoNotif).toBeTruthy();
  });

  it('21. Automatically closes overdue unclosed shift and labels AUTOMATICALLY CLOSED', async () => {
    const db = await getDb();
    const barShift = await getOrCreateOpenShift(db, {
      businessId: biz1Id,
      branchId: branch1Id,
      departmentId: deptBarId,
      openedByUserId: barUserId,
    });
    await db.prepare(`UPDATE shifts SET scheduled_close_at = datetime('now', '-1 hour') WHERE id = ?`).run(barShift.id);

    const closedCount = await runAutoShiftClosingSweep(db);
    expect(closedCount).toBeGreaterThanOrEqual(1);

    const rpt = (await db
      .prepare(`SELECT * FROM daily_closing_reports WHERE shift_id = ?`)
      .get(barShift.id)) as Record<string, unknown>;
    expect(rpt.close_type).toBe('automatically_closed');

    const unclosedAlert = await db
      .prepare(`SELECT * FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'unclosed_shift_auto_closed'`)
      .get(biz1Id);
    expect(unclosedAlert).toBeTruthy();
  });

  it('23-24. Blocks unauthorized stock changes and enforces strict cross-business tenant isolation', async () => {
    // 23. Kitchen staff tries to run an unapproved 'adjusted' stock change -> 403 + alert
    const unauthRes = await staffInventoryRoute(
      makeJsonRequest(
        'http://localhost/api/staff/inventory',
        'POST',
        { productId: ingRiceId, movementType: 'adjusted', quantity: 5, reason: 'Sneaky adjust' },
        kitchenCookie
      )
    );
    expect(unauthRes.status).toBe(403);

    // 24. Business 2 operational Manager tries to access Business 1 product via staff inventory API -> 403 cross-tenant alert
    const db = await getDb();
    const b2Br = (await db.prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`).get(biz2Id)) as { id: string };
    const b2MgrUid = newId('usr');
    await db
      .prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES (?, 'mgr2@sapphire.test', ?, 'Sapphire Manager', 'staff')`)
      .run(b2MgrUid, hashPassword('StaffPass123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
         VALUES (?, ?, ?, ?, NULL, 'manager', 'SAP-MGR', ?)`
      )
      .run(newId('emp'), b2MgrUid, biz2Id, b2Br.id, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager));
    const biz2MgrLogin = await loginRoute(
      makeJsonRequest('http://localhost/api/auth/login', 'POST', {
        email: 'mgr2@sapphire.test',
        password: 'StaffPass123!',
        portal: 'staff',
      })
    );
    const biz2MgrCookie = biz2MgrLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    void ceo2Cookie;

    const crossRes = await staffInventoryRoute(
      makeJsonRequest(
        'http://localhost/api/staff/inventory',
        'POST',
        { productId: ingRiceId, movementType: 'wastage', quantity: 1, reason: 'Cross tenant probe' },
        biz2MgrCookie
      )
    );
    expect(crossRes.status).toBe(403);

    const crossAlert = await db
      .prepare(`SELECT * FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'cross_tenant_attempt'`)
      .get(biz2Id);
    expect(crossAlert).toBeTruthy();
  });

  it('25-26. Synchronizes offline queued transactions & prevents duplicate sales/deductions', async () => {
    const db = await getDb();
    const beforeQty = ((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(ingRiceId)) as { current_qty: number }).current_qty;

    const clientTxId = `offline-test-${Date.now()}`;
    const payload = {
      items: [
        {
          clientTxId,
          type: 'pos_order',
          createdAt: '2026-12-13T08:00:00Z',
          payload: {
            branchId: branch1Id,
            customerName: 'Offline Cash Walk-in',
            orderType: 'dine_in',
            items: [{ productId: mealJollofId, quantity: 1 }],
            payments: [{ method: 'cash', amount: 9000 }],
          },
        },
      ],
    };

    const res1 = await syncBatchRoute(
      makeJsonRequest('http://localhost/api/sync/batch', 'POST', payload, kitchenCookie)
    );
    expect(res1.status).toBe(200);
    const j1 = await res1.json();
    expect(j1.results[0].status).toBe('committed');

    const afterFirstQty = ((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(ingRiceId)) as { current_qty: number }).current_qty;
    expect(afterFirstQty).toBe(beforeQty - 0.5);

    const res2 = await syncBatchRoute(
      makeJsonRequest('http://localhost/api/sync/batch', 'POST', payload, kitchenCookie)
    );
    const j2 = await res2.json();
    expect(j2.results[0].status).toBe('deduplicated');

    const afterSecondQty = ((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(ingRiceId)) as { current_qty: number }).current_qty;
    expect(afterSecondQty).toBe(afterFirstQty);
  });

  it('27. Reconciles Revenue, COGS, Expenses, Gross Profit & Net Profit accurately', async () => {
    const db = await getDb();
    await db
      .prepare(
        `INSERT INTO expenses (id, business_id, branch_id, category, description, amount, expense_date)
         VALUES (?, ?, ?, 'Utilities', 'Generator Diesel', 15000, '2026-12-13')`
      )
      .run(newId('exp'), biz1Id, branch1Id);

    const metrics = await computeExecutiveMetrics(db, biz1Id);
    // Revenue = Room (50,000 + 62,500 = 112,500) + Order 1 (38,250) + Offline Order (9,000) = 159,750
    expect(metrics.totalRevenue).toBe(159750);
    // COGS = Order 1 (2*1000 rice + 150/750*45000 hennessy = 2000 + 9000 = 11,000) + Offline Order (1*1000 = 1,000) = 12,000
    expect(metrics.cogs).toBe(12000);
    expect(metrics.grossProfit).toBe(147750);
    expect(metrics.operatingExpenses).toBe(15000);
    expect(metrics.netProfit).toBe(132750);
    expect(metrics.hasRecordedExpenses).toBe(true);
  });
});
