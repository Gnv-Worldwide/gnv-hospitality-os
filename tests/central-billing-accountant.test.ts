import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NextRequest } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-os-billing-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'billing-accountant-test-secret';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { subscribeBusinessEvents, LiveFinancialEvent } from '@/lib/events/bus';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as staffCustomersGet, POST as staffCustomersPost } from '@/app/api/staff/customers/route';
import { POST as staffBillingPost } from '@/app/api/staff/billing/route';
import { POST as staffReceptionPost } from '@/app/api/staff/reception/route';
import { GET as accountantDashboardGet } from '@/app/api/accountant/dashboard/route';
import { GET as accountantFolioGet } from '@/app/api/accountant/folios/[id]/route';
import { POST as accountantFolioPayPost } from '@/app/api/accountant/folios/[id]/pay/route';
import { POST as accountantFolioRefundPost } from '@/app/api/accountant/folios/[id]/refund/route';
import { POST as syncBatchPost } from '@/app/api/sync/batch/route';

function reqWithCookie(url: string, method: string, body?: unknown, cookie?: string): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('Centralized Customer Database, Departmental Billing, Accountant Portal & Receipts (21 Scenarios)', () => {
  let bizAId = '';
  let branchAId = '';
  let bizBCookie = '';

  let deptRecId = '';
  let deptKitId = '';
  let deptBarId = '';
  let deptLndId = '';

  let recepCookie = '';
  let waiterCookie = '';
  let barCookie = '';
  let laundryCookie = '';
  let accountantCookie = '';

  let room204Id = '';
  let table05Id = '';
  let friedRiceId = '';
  let chickenId = '';
  let drinksId = '';
  let laundrySrvId = '';

  let johnCustomerId = '';
  let table05FolioId = '';
  let room204FolioId = '';
  let room204AccomChargeId = '';

  beforeAll(async () => {
    await getDb();

    // Business A (Tax 0% & Service 0% for exact prompt example figures: 80k room + 8k + 5k + 10k + 4k = 107k)
    const regA = await registerBusinessRoute(
      reqWithCookie('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Grand Meridian Hotel',
        category: 'Hotels',
        address: '100 Waterfront Way',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        taxRate: 0,
        serviceChargeRate: 0,
        ownerName: 'Chief Meridian',
        ownerEmail: 'ceo@meridian.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const dataA = await regA.json();
    bizAId = dataA.business.id;
    branchAId = dataA.business.primaryBranchId;

    // Business B (for tenant isolation verification)
    const regB = await registerBusinessRoute(
      reqWithCookie('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Other Rival Hotel',
        category: 'Hotels',
        address: '2 Rival Road',
        city: 'Abuja',
        state: 'FCT',
        country: 'Nigeria',
        ownerName: 'Rival CEO',
        ownerEmail: 'ceo@rival.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    bizBCookie = regB.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const db = await getDb();
    const depts = (await db.prepare(`SELECT id, type FROM departments WHERE business_id = ?`).all(bizAId)) as Array<{
      id: string;
      type: string;
    }>;
    deptRecId = depts.find((d) => d.type === 'reception')!.id;
    deptKitId = depts.find((d) => d.type === 'kitchen')!.id;
    deptBarId = depts.find((d) => d.type === 'bar')!.id;
    deptLndId = newId('dept');
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Laundry', 'laundry')`)
      .run(deptLndId, bizAId, branchAId);

    const makeStaff = async (
      email: string,
      name: string,
      role: keyof typeof ROLE_DEFAULT_PERMISSIONS,
      deptId: string | null,
      extraPerms: string[] = []
    ) => {
      const uid = newId('usr');
      await db
        .prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES (?, ?, ?, ?, 'staff')`)
        .run(uid, email, hashPassword('StaffPass123!'), name);
      const perms = Array.from(new Set([...ROLE_DEFAULT_PERMISSIONS[role], ...extraPerms]));
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(newId('emp'), uid, bizAId, branchAId, deptId, role, `E-${uid.slice(-5)}`, JSON.stringify(perms));

      const lr = await loginRoute(
        reqWithCookie('http://localhost/api/auth/login', 'POST', { email, password: 'StaffPass123!', portal: 'staff' })
      );
      return { cookie: lr.cookies.get(SESSION_COOKIE_NAME)?.value || '', redirectTo: (await lr.json()).redirectTo };
    };

    recepCookie = (await makeStaff('rec@meridian.test', 'Ruth Reception', 'receptionist', deptRecId)).cookie;
    waiterCookie = (await makeStaff('waiter@meridian.test', 'Wale Waiter', 'waiter', deptKitId)).cookie;
    barCookie = (await makeStaff('bar@meridian.test', 'Bola Bar', 'bar', deptBarId)).cookie;
    laundryCookie = (await makeStaff('laundry@meridian.test', 'Lola Laundry', 'housekeeping', deptLndId)).cookie;

    const accRes = await makeStaff('acc@meridian.test', 'Ayo Accountant', 'accountant', null, ['pos.refund.issue']);
    expect(accRes.redirectTo).toBe('/accountant');
    accountantCookie = accRes.cookie;

    const catId = newId('rcat');
    room204Id = newId('rm');
    table05Id = newId('tbl');
    await db
      .prepare(`INSERT INTO room_categories (id, business_id, branch_id, name, base_price) VALUES (?, ?, ?, 'Executive', 40000)`)
      .run(catId, bizAId, branchAId);
    await db
      .prepare(`INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status) VALUES (?, ?, ?, ?, '204', 40000, 'available')`)
      .run(room204Id, bizAId, branchAId, catId);
    await db
      .prepare(`INSERT INTO tables (id, business_id, branch_id, table_number, zone, capacity) VALUES (?, ?, ?, '05', 'Main Restaurant', 4)`)
      .run(table05Id, bizAId, branchAId);

    friedRiceId = newId('prd');
    chickenId = newId('prd');
    drinksId = newId('prd');
    laundrySrvId = newId('prd');

    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Fried Rice', 'KIT-FR', 'prepared_food', 'plate', 2500, 8000, 100, 100, 1)`
      )
      .run(friedRiceId, bizAId, branchAId, deptKitId);

    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Grilled Chicken', 'KIT-CHK', 'prepared_food', 'pcs', 2000, 5000, 100, 100, 1)`
      )
      .run(chickenId, bizAId, branchAId, deptKitId);

    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Premium Drink Bottle', 'BAR-DRK', 'beverage', 'bottle', 2000, 5000, 100, 100, 1)`
      )
      .run(drinksId, bizAId, branchAId, deptBarId);

    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Laundry Service', 'LND-01', 'service', 'pcs', 500, 4000, 999, 999, 1)`
      )
      .run(laundrySrvId, bizAId, branchAId, deptLndId);
  });

  afterAll(async () => {
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.unlinkSync(TEST_DB_PATH);
    }
  });

  it('1-3. Registers customer, retrieves returning customer by international/local phone, prevents duplicates & isolates tenants', async () => {
    const regRes = await staffCustomersPost(
      reqWithCookie(
        'http://localhost/api/staff/customers',
        'POST',
        {
          fullName: 'John Okeke',
          phone: '+234 803 555 0199',
          email: 'john.okeke@example.com',
          address: '15 Admiralty Way, Lekki',
        },
        recepCookie
      )
    );
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    expect(regJson.alreadyExisted).toBe(false);
    johnCustomerId = regJson.customer.id;

    // Duplicate registration attempt with local 0803 format returns existing customer instead of creating duplicate
    const dupRes = await staffCustomersPost(
      reqWithCookie(
        'http://localhost/api/staff/customers',
        'POST',
        { fullName: 'John Okeke Duplicate', phone: '08035550199' },
        waiterCookie
      )
    );
    expect(dupRes.status).toBe(200);
    const dupJson = await dupRes.json();
    expect(dupJson.alreadyExisted).toBe(true);
    expect(dupJson.customer.id).toBe(johnCustomerId);

    // Returning customer phone lookup retrieves full profile & logs access
    const lookupRes = await staffCustomersGet(
      reqWithCookie('http://localhost/api/staff/customers?phone=08035550199', 'GET', undefined, waiterCookie)
    );
    expect(lookupRes.status).toBe(200);
    const lookupJson = await lookupRes.json();
    expect(lookupJson.exactMatch.id).toBe(johnCustomerId);
    expect(lookupJson.history.customer.full_name).toBe('John Okeke');

    // Cross-tenant isolation: Rival Business B cannot see Business A's customer
    const crossRes = await staffCustomersGet(
      reqWithCookie('http://localhost/api/staff/customers?phone=08035550199', 'GET', undefined, bizBCookie)
    );
    const crossJson = await crossRes.json();
    expect(crossJson.exactMatch).toBeNull();
    expect(crossJson.matches.length).toBe(0);
  });

  it('4-5. Waiter adds food to Table 05 and Accountant sees the unpaid food charge & real-time event immediately', async () => {
    const events: LiveFinancialEvent[] = [];
    const unsub = subscribeBusinessEvents(bizAId, (ev) => events.push(ev));

    const billRes = await staffBillingPost(
      reqWithCookie(
        'http://localhost/api/staff/billing',
        'POST',
        {
          branchId: branchAId,
          departmentId: deptKitId,
          customerId: johnCustomerId,
          locationType: 'restaurant_table',
          tableId: table05Id,
          items: [
            { productId: friedRiceId, quantity: 1 }, // 8,000
            { productId: chickenId, quantity: 1 }, // 5,000
          ],
          collectPaymentNow: false,
        },
        waiterCookie
      )
    );
    unsub();
    expect(billRes.status).toBe(201);
    const billJson = await billRes.json();
    table05FolioId = billJson.folioId;

    // Live SSE bus fired immediately
    expect(events.some((e) => e.type === 'folio_charge' && e.amount === 13000)).toBe(true);

    // Accountant dashboard reflects ₦13,000 Kitchen charge as UNPAID (not cash received!)
    const accRes = await accountantDashboardGet(
      reqWithCookie('http://localhost/api/accountant/dashboard', 'GET', undefined, accountantCookie)
    );
    expect(accRes.status).toBe(200);
    const acc = await accRes.json();
    expect(acc.kpis.kitchenCharges).toBe(13000);
    expect(acc.kpis.totalReceivedToday).toBe(0);
    expect(acc.kpis.totalUnpaidTransactions).toBe(1);
  });

  it('8-10. Reception sells Room 204 (2 nights @ 40k = 80k) with payment, Accountant sees PAID & cannot double-collect', async () => {
    const bookRes = await staffReceptionPost(
      reqWithCookie(
        'http://localhost/api/staff/reception',
        'POST',
        {
          roomId: room204Id,
          customerId: johnCustomerId,
          guestName: 'John Okeke',
          guestPhone: '+2348035550199',
          checkInDate: '2026-12-20',
          checkOutDate: '2026-12-22', // 2 nights = 80,000
          depositAmount: 80000,
          paymentMethod: 'pos_card',
          immediateCheckIn: true,
        },
        recepCookie
      )
    );
    expect(bookRes.status).toBe(201);
    const bookJson = await bookRes.json();
    room204FolioId = bookJson.folioId;
    expect(bookJson.totalAmount).toBe(80000);
    expect(bookJson.balanceDue).toBe(0);

    // Inspect Room 204 folio via Accountant
    const folRes = await accountantFolioGet(
      reqWithCookie(`http://localhost/api/accountant/folios/${room204FolioId}`, 'GET', undefined, accountantCookie),
      { params: Promise.resolve({ id: room204FolioId }) }
    );
    const fol = await folRes.json();
    room204AccomChargeId = fol.charges[0].id;
    expect(fol.charges[0].payment_status).toBe('paid');
    expect(fol.folio.balance_due).toBe(0);

    // Attempting to collect payment again on Room 204's already-PAID folio is blocked (409)
    const dupPayRes = await accountantFolioPayPost(
      reqWithCookie(
        `http://localhost/api/accountant/folios/${room204FolioId}/pay`,
        'POST',
        { payments: [{ method: 'cash', amount: 80000 }] },
        accountantCookie
      ),
      { params: Promise.resolve({ id: room204FolioId }) }
    );
    expect(dupPayRes.status).toBe(409);

    // Accountant KPIs show Room Revenue Received = 80,000 & POS/Card = 80,000
    const accRes = await accountantDashboardGet(
      reqWithCookie('http://localhost/api/accountant/dashboard', 'GET', undefined, accountantCookie)
    );
    const acc = await accRes.json();
    expect(acc.kpis.roomRevenueReceived).toBe(80000);
    expect(acc.kpis.totalPosCardPayments).toBe(80000);
  });

  it('6-7 & 11-16. Bar adds drinks & Laundry adds service to Room 204; partial + consolidated split cash/bank-transfer settlement + receipt', async () => {
    // Bar attendant adds 2 bottles (₦10,000) directly to Room 204's Master Folio
    const barBillRes = await staffBillingPost(
      reqWithCookie(
        'http://localhost/api/staff/billing',
        'POST',
        {
          branchId: branchAId,
          departmentId: deptBarId,
          customerId: johnCustomerId,
          locationType: 'hotel_room',
          roomId: room204Id,
          items: [{ productId: drinksId, quantity: 2 }], // 10,000
        },
        barCookie
      )
    );
    expect(barBillRes.status).toBe(201);
    expect((await barBillRes.json()).folioId).toBe(room204FolioId);

    // Laundry adds ₦4,000 to Room 204's Master Folio
    const lndBillRes = await staffBillingPost(
      reqWithCookie(
        'http://localhost/api/staff/billing',
        'POST',
        {
          branchId: branchAId,
          departmentId: deptLndId,
          customerId: johnCustomerId,
          locationType: 'hotel_room',
          roomId: room204Id,
          items: [{ productId: laundrySrvId, quantity: 1 }], // 4,000
        },
        laundryCookie
      )
    );
    expect(lndBillRes.status).toBe(201);

    // Room 204 folio now has: 80,000 (PAID) + 10,000 (UNPAID) + 4,000 (UNPAID) = 94,000 total, 80,000 paid, 14,000 outstanding
    const folBefore = await (
      await accountantFolioGet(
        reqWithCookie(`http://localhost/api/accountant/folios/${room204FolioId}`, 'GET', undefined, accountantCookie),
        { params: Promise.resolve({ id: room204FolioId }) }
      )
    ).json();
    expect(folBefore.folio.total_charges).toBe(94000);
    expect(folBefore.folio.total_paid).toBe(80000);
    expect(folBefore.folio.balance_due).toBe(14000);

    // Double-collection guard on specific already-paid Accommodation charge
    const dupChargePay = await accountantFolioPayPost(
      reqWithCookie(
        `http://localhost/api/accountant/folios/${room204FolioId}/pay`,
        'POST',
        { folioChargeId: room204AccomChargeId, payments: [{ method: 'cash', amount: 1000 }] },
        accountantCookie
      ),
      { params: Promise.resolve({ id: room204FolioId }) }
    );
    expect(dupChargePay.status).toBe(409);

    // 11-12. Partial payment of ₦5,000 on Room 204 -> remaining balance ₦9,000
    const partRes = await accountantFolioPayPost(
      reqWithCookie(
        `http://localhost/api/accountant/folios/${room204FolioId}/pay`,
        'POST',
        { payments: [{ method: 'cash', amount: 5000 }] },
        accountantCookie
      ),
      { params: Promise.resolve({ id: room204FolioId }) }
    );
    expect(partRes.status).toBe(201);
    const partJson = await partRes.json();
    expect(partJson.balanceDue).toBe(9000);
    expect(partJson.status).toBe('partial');

    // 13-16. Consolidated split payment for remaining ₦9,000 (₦4,000 Cash + ₦5,000 Bank Transfer)
    const finalPayRes = await accountantFolioPayPost(
      reqWithCookie(
        `http://localhost/api/accountant/folios/${room204FolioId}/pay`,
        'POST',
        {
          payments: [
            { method: 'cash', amount: 4000 },
            { method: 'bank_transfer', amount: 5000, providerRef: 'GTB-889911' },
          ],
        },
        accountantCookie
      ),
      { params: Promise.resolve({ id: room204FolioId }) }
    );
    expect(finalPayRes.status).toBe(201);
    const finalJson = await finalPayRes.json();
    expect(finalJson.balanceDue).toBe(0);
    expect(finalJson.status).toBe('paid');
    expect(finalJson.receiptNumber).toMatch(/^RCP-/);
    expect(finalJson.paymentRefs.length).toBe(2);

    // Also settle Table 05 (₦13,000) and verify consolidated receipt details
    const tblPayRes = await accountantFolioPayPost(
      reqWithCookie(
        `http://localhost/api/accountant/folios/${table05FolioId}/pay`,
        'POST',
        { payments: [{ method: 'cash', amount: 13000 }] },
        accountantCookie
      ),
      { params: Promise.resolve({ id: table05FolioId }) }
    );
    expect(tblPayRes.status).toBe(201);

    const receiptDetails = await (
      await accountantFolioGet(
        reqWithCookie(`http://localhost/api/accountant/folios/${room204FolioId}`, 'GET', undefined, accountantCookie),
        { params: Promise.resolve({ id: room204FolioId }) }
      )
    ).json();
    expect(receiptDetails.charges.length).toBe(3); // Reception + Bar + Laundry
    expect(receiptDetails.charges.every((c: { payment_status: string }) => c.payment_status === 'paid')).toBe(true);
    expect(receiptDetails.payments.length).toBe(4); // 80k pos + 5k cash + 4k cash + 5k transfer
  });

  it('17-20. Processes authorized refund, verifies Accountant dashboard, blocks unauthorized staff & ensures traceable refs', async () => {
    // 19. Waiter cannot access Accountant dashboard or process refund
    const unauthAcc = await accountantDashboardGet(
      reqWithCookie('http://localhost/api/accountant/dashboard', 'GET', undefined, waiterCookie)
    );
    expect(unauthAcc.status).toBe(403);

    const unauthRefund = await accountantFolioRefundPost(
      reqWithCookie(
        `http://localhost/api/accountant/folios/${table05FolioId}/refund`,
        'POST',
        { amount: 2000, paymentMethod: 'cash', reason: 'Unauthorized attempt' },
        waiterCookie
      ),
      { params: Promise.resolve({ id: table05FolioId }) }
    );
    expect(unauthRefund.status).toBe(403);

    // 17-18. Authorized Accountant processes ₦3,000 refund
    const rfdRes = await accountantFolioRefundPost(
      reqWithCookie(
        `http://localhost/api/accountant/folios/${table05FolioId}/refund`,
        'POST',
        { amount: 3000, paymentMethod: 'cash', reason: 'Customer returned side dish' },
        accountantCookie
      ),
      { params: Promise.resolve({ id: table05FolioId }) }
    );
    expect(rfdRes.status).toBe(201);
    const rfdJson = await rfdRes.json();
    expect(rfdJson.refundRef).toMatch(/^RFD-/);

    const acc = await (
      await accountantDashboardGet(
        reqWithCookie('http://localhost/api/accountant/dashboard', 'GET', undefined, accountantCookie)
      )
    ).json();
    expect(acc.kpis.totalRefunds).toBe(3000);
    // Cash = 5000 + 4000 + 13000 = 22000; Bank Transfer = 5000; POS = 80000
    expect(acc.kpis.totalCashReceived).toBe(22000);
    expect(acc.kpis.totalBankTransfers).toBe(5000);
    expect(acc.kpis.totalPosCardPayments).toBe(80000);
    expect(acc.transactionsFeed.every((t: { charge_ref: string }) => t.charge_ref.startsWith('CHG-'))).toBe(true);
    expect(acc.payments.every((p: { payment_ref: string }) => /^(PAY|RFD|REV)-/.test(p.payment_ref))).toBe(true);
  });

  it('21. Offline customer_bill syncs cleanly via /api/sync/batch without duplicates', async () => {
    const clientTxId = `off-bill-test-${Date.now()}`;
    const payload = {
      items: [
        {
          clientTxId,
          type: 'customer_bill',
          createdAt: '2026-12-13T10:00:00Z',
          payload: {
            branchId: branchAId,
            customerName: 'Offline Returning Guest',
            customerPhone: '+2348035550199', // Matches John Okeke!
            locationType: 'restaurant_table',
            tableId: table05Id,
            items: [{ productId: chickenId, quantity: 1 }], // 5,000
          },
        },
      ],
    };

    const sync1 = await syncBatchPost(
      reqWithCookie('http://localhost/api/sync/batch', 'POST', payload, waiterCookie)
    );
    expect(sync1.status).toBe(200);
    const j1 = await sync1.json();
    expect(j1.results[0].status).toBe('committed');

    // Replay same offline queue item -> deduplicated
    const sync2 = await syncBatchPost(
      reqWithCookie('http://localhost/api/sync/batch', 'POST', payload, waiterCookie)
    );
    const j2 = await sync2.json();
    expect(j2.results[0].status).toBe('deduplicated');

    const acc = await (
      await accountantDashboardGet(
        reqWithCookie('http://localhost/api/accountant/dashboard', 'GET', undefined, accountantCookie)
      )
    ).json();
    // Kitchen charges: 13,000 (initial) + 5,000 (synced once) = 18,000
    expect(acc.kpis.kitchenCharges).toBe(18000);
  });
});
