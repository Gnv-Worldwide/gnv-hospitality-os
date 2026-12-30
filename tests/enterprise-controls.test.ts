import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NextRequest } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-os-enterprise-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'enterprise-test-secret';

import { closeDbForTest, getDb, newId, withTransaction } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import {
  closeCashierSession,
  computeCashierDrawerMetrics,
  openCashierSession,
  recordCashierDrawerExpense,
} from '@/lib/domain/cashier';
import { recordPhysicalStockCount } from '@/lib/domain/inventory';
import { createAndRouteOrder, processOrderPaymentOrRefund } from '@/lib/domain/orders';
import { reviewApprovalRequest, submitApprovalRequest } from '@/lib/domain/approvals';
import { computeExecutiveMetrics } from '@/lib/domain/accounting';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as staffCashierRoute } from '@/app/api/staff/cashier/route';
import { POST as managerApprovalsRoute } from '@/app/api/manager/approvals/route';
import { PATCH as managerProductsRoute } from '@/app/api/manager/products/route';
import { GET as qrResolveRoute } from '@/app/api/public/qr/[token]/route';
import { POST as qrOrderRoute } from '@/app/api/public/qr/order/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('Enterprise Controls: Cashier, Stock Custodian, Approvals, Performance, QR & Multi-Branch', () => {
  let bizId = '';
  let lagosBranchId = '';
  let abujaBranchId = '';
  let enuguBranchId = '';
  let deptLagosBarId = '';
  let deptLagosKitId = '';
  let deptAbujaBarId = '';
  let deptEnuguBarId = '';
  let ceoCookie = '';
  let cashierUserId = '';
  let cashierCookie = '';
  let barCustodianUserId = '';
  let barProdId = '';
  let kitProdId = '';
  let tableQrToken = '';
  let roomQrToken = '';
  let testOrderId = '';

  beforeAll(async () => {
    await getDb();
    const res = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Savanna Signature Hotels',
        category: 'Hotels',
        address: '12 Victoria Island',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Chukwuemeka CEO',
        ownerEmail: 'ceo@savanna.test',
        ownerPassword: 'CeoPassword123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const data = await res.json();
    bizId = data.business.id;
    lagosBranchId = data.business.primaryBranchId;
    ceoCookie = res.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const db = await getDb();
    const lagosDepts = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ? AND branch_id = ?`)
      .all(bizId, lagosBranchId)) as Array<{ id: string; type: string }>;
    deptLagosBarId = lagosDepts.find((d) => d.type === 'bar')!.id;
    deptLagosKitId = lagosDepts.find((d) => d.type === 'kitchen')!.id;

    // Create Abuja & Enugu branches under the same CEO
    abujaBranchId = newId('br');
    enuguBranchId = newId('br');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country) VALUES (?, ?, 'Abuja Wuse Branch', 'ABJ-01', '5 Aminu Kano', 'Abuja', 'FCT', 'Nigeria')`
      )
      .run(abujaBranchId, bizId);
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country) VALUES (?, ?, 'Enugu GRA Branch', 'ENU-01', '18 Independence Layout', 'Enugu', 'Enugu', 'Nigeria')`
      )
      .run(enuguBranchId, bizId);

    deptAbujaBarId = newId('dept');
    deptEnuguBarId = newId('dept');
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Abuja Lounge Bar', 'bar')`)
      .run(deptAbujaBarId, bizId, abujaBranchId);
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Enugu Palm Bar', 'bar')`)
      .run(deptEnuguBarId, bizId, enuguBranchId);

    // Create Cashier & Bar Custodian staff accounts
    cashierUserId = newId('usr');
    barCustodianUserId = newId('usr');
    await db
      .prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES (?, 'cashier@savanna.test', ?, 'Nkechi Cashier', 'staff')`)
      .run(cashierUserId, hashPassword('Staff123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
         VALUES (?, ?, ?, ?, ?, 'cashier', 'EMP-C1', ?)`
      )
      .run(newId('emp'), cashierUserId, bizId, lagosBranchId, deptLagosBarId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.cashier));

    await db
      .prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES (?, 'custodian@savanna.test', ?, 'Ikechukwu Bar Custodian', 'staff')`)
      .run(barCustodianUserId, hashPassword('Staff123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
         VALUES (?, ?, ?, ?, ?, 'bar', 'EMP-B1', ?)`
      )
      .run(newId('emp'), barCustodianUserId, bizId, lagosBranchId, deptLagosBarId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.bar));

    const loginRes = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'cashier@savanna.test',
        password: 'Staff123!',
        portal: 'staff',
      })
    );
    cashierCookie = loginRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Products with custodian on bar product (50 bottles)
    barProdId = newId('prd');
    kitProdId = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, custodian_user_id, is_available)
         VALUES (?, ?, ?, ?, 'Star Lager Bottle', 'BAR-STR-50', 'beverage', 'bottle', 800, 1500, 50, 50, 10, ?, 1)`
      )
      .run(barProdId, bizId, lagosBranchId, deptLagosBarId, barCustodianUserId);

    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_available)
         VALUES (?, ?, ?, ?, 'Pepper Soup Bowl', 'KIT-PEP-01', 'prepared_food', 'bowl', 1500, 5000, 40, 40, 5, 1)`
      )
      .run(kitProdId, bizId, lagosBranchId, deptLagosKitId);

    // Table & Room with QR tokens
    tableQrToken = 'qr_tbl_test_t9';
    roomQrToken = 'qr_rm_test_305';
    await db
      .prepare(
        `INSERT INTO tables (id, business_id, branch_id, table_number, zone, capacity, qr_token) VALUES (?, ?, ?, 'T9', 'Poolside', 4, ?)`
      )
      .run(newId('tbl'), bizId, lagosBranchId, tableQrToken);

    const rcat = newId('rcat');
    await db
      .prepare(`INSERT INTO room_categories (id, business_id, branch_id, name, base_price) VALUES (?, ?, ?, 'Suite', 90000)`)
      .run(rcat, bizId, lagosBranchId);
    await db
      .prepare(
        `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, qr_token, status) VALUES (?, ?, ?, ?, '305', 90000, ?, 'available')`
      )
      .run(newId('rm'), bizId, lagosBranchId, rcat, roomQrToken);
  });

  afterAll(async () => {
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.unlinkSync(TEST_DB_PATH);
    }
  });

  it('1. Cashier Accountability: tracks opening cash, sales, refunds, expenses, expected vs actual & flags variance', async () => {
    const db = await getDb();
    // Open drawer with 10,000
    const openRes = await staffCashierRoute(
      makeJsonReq(
        'http://localhost/api/staff/cashier',
        'POST',
        { action: 'open', departmentId: deptLagosBarId, openingCash: 10000 },
        cashierCookie
      )
    );
    expect(openRes.status).toBe(201);
    const drawerId = (await openRes.json()).drawer.id as string;

    // Cashier records a cash order (2 bowls Pepper Soup = 10,000 + 7.5% + 5% = 11,250)
    const ord = await withTransaction((tx) =>
      createAndRouteOrder(tx, {
        businessId: bizId,
        branchId: lagosBranchId,
        customerName: 'Table Guest',
        orderType: 'dine_in',
        items: [{ productId: kitProdId, quantity: 2 }],
        payments: [{ method: 'cash', amount: 11250 }],
        createdByUserId: cashierUserId,
        createdByName: 'Nkechi Cashier',
      })
    );
    testOrderId = ord.orderId;

    // Issue cash refund of 1,250
    await withTransaction((tx) =>
      processOrderPaymentOrRefund(tx, {
        businessId: bizId,
        orderId: testOrderId,
        departmentId: deptLagosBarId,
        paymentMethod: 'cash',
        paymentType: 'refund',
        amount: 1250,
        actorUserId: cashierUserId,
        actorName: 'Nkechi Cashier',
        notes: 'Partial item return',
      })
    );

    // Record cash drawer expense of 2,000
    await withTransaction((tx) =>
      recordCashierDrawerExpense(tx, {
        businessId: bizId,
        branchId: lagosBranchId,
        departmentId: deptLagosBarId,
        cashierSessionId: drawerId,
        cashierUserId,
        cashierName: 'Nkechi Cashier',
        category: 'Supplies',
        description: 'Ice block purchase',
        amount: 2000,
      })
    );

    // Expected = 10,000 + 11,250 - 1,250 - 2,000 = 18,000
    const row = (await db.prepare(`SELECT * FROM cashier_sessions WHERE id = ?`).get(drawerId)) as Record<string, unknown>;
    const live = await computeCashierDrawerMetrics(db, row);
    expect(live.expectedCash).toBe(18000);

    // Close drawer with 16,500 actual -> -1,500 variance & LP alert
    const closed = await withTransaction((tx) =>
      closeCashierSession(tx, {
        businessId: bizId,
        cashierSessionId: drawerId,
        closedByUserId: cashierUserId,
        closedByName: 'Nkechi Cashier',
        actualCash: 16500,
        notes: 'Shortage on count',
      })
    );
    expect(closed.cashVariance).toBe(-1500);

    const lp = await db
      .prepare(`SELECT * FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'cashier_drawer_variance' AND employee_user_id = ?`)
      .get(bizId, cashierUserId);
    expect(lp).toBeTruthy();
  });

  it('2. Stock Variance Detection: 50 expected vs 43 counted records 7-unit shortage, identifies custodian & flags alert', async () => {
    const db = await getDb();
    const audit = await withTransaction((tx) =>
      recordPhysicalStockCount(tx, {
        businessId: bizId,
        productId: barProdId,
        countedQty: 43,
        countedByUserId: cashierUserId,
        countedByName: 'Nkechi Cashier',
        notes: 'Evening bar physical audit',
      })
    );

    expect(audit.expectedQty).toBe(50);
    expect(audit.countedQty).toBe(43);
    expect(audit.varianceQty).toBe(-7);
    expect(audit.custodianUserId).toBe(barCustodianUserId);
    expect(audit.custodianName).toBe('Ikechukwu Bar Custodian');
    expect(audit.flagged).toBe(true);

    const alert = (await db
      .prepare(`SELECT * FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'stock_variance' AND employee_user_id = ?`)
      .get(bizId, barCustodianUserId)) as { explanation: string };
    expect(alert.explanation).toContain('7-bottle shortage');
    expect(alert.explanation).toContain('Ikechukwu Bar Custodian');
  });

  it('3. Management Approval System: blocks direct staff price edit and executes on CEO approval', async () => {
    // Staff cannot directly change product prices
    const blockedRes = await managerProductsRoute(
      makeJsonReq('http://localhost/api/manager/products', 'PATCH', { id: barProdId, sellingPrice: 999 }, cashierCookie)
    );
    expect(blockedRes.status).toBe(403);

    // Staff submits approval request
    const db = await getDb();
    const { id: reqId } = await withTransaction((tx) =>
      submitApprovalRequest(tx, {
        businessId: bizId,
        branchId: lagosBranchId,
        departmentId: deptLagosBarId,
        requestedByUserId: cashierUserId,
        requestedByName: 'Nkechi Cashier',
        requestType: 'price_change',
        entityType: 'product',
        entityId: barProdId,
        payload: { newSellingPrice: 1800 },
        reason: 'Supplier price increase',
      })
    );

    // CEO approves request -> updates selling price to 1800
    const approveRes = await managerApprovalsRoute(
      makeJsonReq(
        'http://localhost/api/manager/approvals',
        'POST',
        { requestId: reqId, decision: 'approved', reviewNotes: 'Approved for Lagos Bar' },
        ceoCookie
      )
    );
    expect(approveRes.status).toBe(200);

    const updatedProd = (await db.prepare(`SELECT selling_price FROM products WHERE id = ?`).get(barProdId)) as { selling_price: number };
    expect(updatedProd.selling_price).toBe(1800);
  });

  it('4. Employee Performance Tracking: aggregates orders, transactions, sales, refunds & discrepancies', async () => {
    const db = await getDb();
    const metrics = await computeExecutiveMetrics(db, bizId);
    const cashierPerf = metrics.salesByEmployee.find((e) => e.userId === cashierUserId)!;
    const custodianPerf = metrics.salesByEmployee.find((e) => e.userId === barCustodianUserId)!;

    expect(cashierPerf.ordersProcessed).toBeGreaterThanOrEqual(1);
    expect(cashierPerf.txCount).toBeGreaterThanOrEqual(1);
    expect(cashierPerf.total).toBe(11250);
    expect(cashierPerf.refundsCount).toBe(1);
    expect(cashierPerf.refundsTotal).toBe(1250);
    expect(cashierPerf.discrepanciesCount).toBeGreaterThanOrEqual(1);

    expect(custodianPerf.discrepanciesCount).toBeGreaterThanOrEqual(1);
  });

  it('5. QR Code Ordering: resolves table & room QR tokens and auto-routes split orders to Kitchen & Bar', async () => {
    const tblRes = await qrResolveRoute(new NextRequest(`http://localhost/api/public/qr/${tableQrToken}`), {
      params: Promise.resolve({ token: tableQrToken }),
    });
    expect(tblRes.status).toBe(200);
    const tblJson = await tblRes.json();
    expect(tblJson.kind).toBe('table');
    expect(tblJson.orderType).toBe('dine_in');

    const rmRes = await qrResolveRoute(new NextRequest(`http://localhost/api/public/qr/${roomQrToken}`), {
      params: Promise.resolve({ token: roomQrToken }),
    });
    expect(rmRes.status).toBe(200);
    const rmJson = await rmRes.json();
    expect(rmJson.kind).toBe('room');
    expect(rmJson.orderType).toBe('room_service');

    // Place mixed QR order from Table T9 (Pepper Soup -> Kitchen + Star Lager -> Bar)
    const ordRes = await qrOrderRoute(
      makeJsonReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: tableQrToken,
        guestName: 'QR Diner',
        paymentMethod: 'cash',
        items: [
          { productId: kitProdId, quantity: 1 },
          { productId: barProdId, quantity: 2 },
        ],
      })
    );
    expect(ordRes.status).toBe(201);
    const ordJson = await ordRes.json();
    expect(ordJson.departmentOrders.length).toBe(2);
  });

  it('6. Multi-Branch Management: isolates Lagos, Abuja & Enugu branch metrics under one CEO account', async () => {
    const db = await getDb();
    const enuguProdId = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Enugu Palm Wine', 'ENU-PW-01', 'beverage', 'bottle', 500, 2000, 20, 20, 1)`
      )
      .run(enuguProdId, bizId, enuguBranchId, deptEnuguBarId);

    await withTransaction((tx) =>
      createAndRouteOrder(tx, {
        businessId: bizId,
        branchId: enuguBranchId,
        customerName: 'Enugu Guest',
        orderType: 'dine_in',
        items: [{ productId: enuguProdId, quantity: 3 }],
        payments: [{ method: 'bank_transfer', amount: 6750 }],
      })
    );

    await db
      .prepare(
        `INSERT INTO expenses (id, business_id, branch_id, category, description, amount, expense_date)
         VALUES (?, ?, ?, 'Rent', 'Abuja Lounge Utilities', 4000, '2026-12-13')`
      )
      .run(newId('exp'), bizId, abujaBranchId);

    const lagosMetrics = await computeExecutiveMetrics(db, bizId, lagosBranchId);
    const abujaMetrics = await computeExecutiveMetrics(db, bizId, abujaBranchId);
    const enuguMetrics = await computeExecutiveMetrics(db, bizId, enuguBranchId);
    const consolidated = await computeExecutiveMetrics(db, bizId);

    expect(lagosMetrics.totalRevenue).toBe(10000); // 11250 - 1250 refund
    expect(abujaMetrics.totalRevenue).toBe(0);
    expect(abujaMetrics.operatingExpenses).toBe(4000);
    expect(enuguMetrics.totalRevenue).toBe(6750);
    expect(enuguMetrics.operatingExpenses).toBe(0);
    expect(consolidated.branchBreakdown.length).toBe(3);
    expect(consolidated.totalRevenue).toBe(16750);
  });
});
