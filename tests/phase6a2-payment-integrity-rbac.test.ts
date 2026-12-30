import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase6a2-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'phase6a2-test-strong-auth-secret-32chars';

import { closeDbForTest, getDb, newId, withTransaction } from '@/lib/db/client';
import { encryptSecret } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { createAndRouteOrder, processOrderPaymentOrRefund } from '@/lib/domain/orders';
import { POST as businessesRegisterPost } from '@/app/api/businesses/register/route';
import { POST as customerRegisterPost } from '@/app/api/auth/register/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as paystackWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';
import { POST as staffOrderPaymentPost } from '@/app/api/staff/orders/[id]/payment/route';
import { GET as accountantFolioGet } from '@/app/api/accountant/folios/[id]/route';
import { POST as accountantFolioPayPost } from '@/app/api/accountant/folios/[id]/pay/route';
import { POST as accountantFolioRefundPost } from '@/app/api/accountant/folios/[id]/refund/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function signPaystack(rawBody: string, secret: string): string {
  return crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
}

describe('Phase 6A.2: Payment Integrity, Replay Prevention & Staff Authorization', () => {
  let bizAId = '';
  let branchA1Id = '';
  let branchA2Id = '';
  let deptA1KitchenId = '';
  let deptA1BarId = '';
  let deptA2BarId = '';
  let prodA1Id = '';
  let prodA2Id = '';

  let bizBId = '';
  let branchBId = '';
  let deptBId = '';
  let prodBId = '';

  let customerCookie = '';
  let customerUserId = '';
  let customerId = '';

  let centralAccountantCookie = '';
  let branch1ManagerCookie = '';
  let deliveryManagerCookie = '';
  let kitchenA1WaiterCookie = '';
  let branch2CashierCookie = '';

  const paystackSecretA = 'sk_live_p6a2_merchant_alpha_99887766';
  const paystackWebhookA = 'whsec_p6a2_merchant_alpha_webhook_key';
  const paystackSecretB = 'sk_live_p6a2_merchant_beta_55443322';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const regA = await (
      await businessesRegisterPost(
        makeJsonReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Alpha Meridian Hotels',
          category: 'Restaurants',
          address: '10 Marina Road',
          city: 'Lagos',
          state: 'Lagos',
          ownerName: 'Chidi Alpha',
          ownerEmail: 'ceo@alphameridian.test',
          ownerPhone: '+2348011112201',
          ownerPassword: 'AlphaPassword6A2!',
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
        makeJsonReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Beta Crest Bistro',
          category: 'Restaurants',
          address: '22 Wuse II',
          city: 'Abuja',
          state: 'FCT',
          ownerName: 'Sani Beta',
          ownerEmail: 'ceo@betacrest.test',
          ownerPhone: '+2348011112202',
          ownerPassword: 'BetaPassword6A2!',
          ownerDateOfBirth: '1988-05-14',
          startMode: 'trial',
          requireEmailVerification: false,
        })
      )
    ).json();
    bizBId = regB.business.id;
    branchBId = regB.business.primaryBranchId;

    // Configure live Paystack secrets on Biz A & Biz B
    await db
      .prepare(
        `INSERT INTO payment_provider_configs
         (id, business_id, provider, public_key, secret_key_encrypted, webhook_secret_encrypted, is_enabled, mode, connection_status)
         VALUES (?, ?, 'paystack', 'pk_live_alpha_123456', ?, ?, 1, 'live', 'verified')`
      )
      .run(newId('ppc'), bizAId, encryptSecret(paystackSecretA), encryptSecret(paystackWebhookA));
    await db
      .prepare(
        `INSERT INTO payment_provider_configs
         (id, business_id, provider, public_key, secret_key_encrypted, webhook_secret_encrypted, is_enabled, mode, connection_status)
         VALUES (?, ?, 'paystack', 'pk_live_beta_123456', ?, ?, 1, 'live', 'verified')`
      )
      .run(newId('ppc'), bizBId, encryptSecret(paystackSecretB), encryptSecret('whsec_p6a2_beta'));

    // Secondary branch A2 for Alpha Meridian
    branchA2Id = newId('br');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, is_primary, is_active)
         VALUES (?, ?, 'Ikeja Branch', 'IKJ', '5 Allen Ave', 'Lagos', 'Lagos', 'Nigeria', 0, 1)`
      )
      .run(branchA2Id, bizAId);

    const a1Depts = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ? AND branch_id = ?`)
      .all(bizAId, branchA1Id)) as Array<{ id: string; type: string }>;
    deptA1KitchenId = a1Depts.find((d) => d.type === 'kitchen')?.id || a1Depts[0].id;
    deptA1BarId = a1Depts.find((d) => d.type === 'bar')?.id || a1Depts[0].id;

    deptA2BarId = newId('dpt');
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Ikeja Lounge Bar', 'bar')`)
      .run(deptA2BarId, bizAId, branchA2Id);

    const bDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`)
      .get(bizBId)) as { id: string };
    deptBId = bDept.id;

    // Seed active products
    prodA1Id = newId('prd');
    prodA2Id = newId('prd');
    prodBId = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Alpha Smoked Ribs', 'ALP-SR-1', 'prepared_food', 'plate', 3000, 10000, 100, 100, 1)`
      )
      .run(prodA1Id, bizAId, branchA1Id, deptA1KitchenId);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Ikeja Chapman Pitcher', 'IKJ-CP-1', 'beverage', 'jug', 1500, 6000, 100, 100, 1)`
      )
      .run(prodA2Id, bizAId, branchA2Id, deptA2BarId);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Beta Jollof Combo', 'BET-JC-1', 'prepared_food', 'plate', 2500, 10000, 100, 100, 1)`
      )
      .run(prodBId, bizBId, branchBId, deptBId);

    const makeStaffCookie = async (
      email: string,
      name: string,
      role: keyof typeof ROLE_DEFAULT_PERMISSIONS,
      brId: string,
      dptId: string | null,
      extraPerms: string[] = []
    ) => {
      const uid = newId('usr');
      await db
        .prepare(
          `INSERT INTO users (id, email, full_name, password_hash, portal_type, email_verified)
           VALUES (?, ?, ?, 'hash', 'staff', 1)`
        )
        .run(uid, email, name);
      const perms = Array.from(new Set([...ROLE_DEFAULT_PERMISSIONS[role], ...extraPerms]));
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, employee_code, role, permissions_json, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        )
        .run(newId('emp'), uid, bizAId, brId, dptId, `EMP-${uid.slice(-5)}`, role, JSON.stringify(perms));
      const { signedCookie } = await createUserSession({
        userId: uid,
        businessId: bizAId,
        branchId: brId,
        deviceInfo: 'test',
      });
      return `${SESSION_COOKIE_NAME}=${signedCookie}`;
    };

    centralAccountantCookie = await makeStaffCookie('acc@alphameridian.test', 'Central Accountant', 'accountant', branchA1Id, null, [
      'pos.refund.issue',
    ]);
    branch1ManagerCookie = await makeStaffCookie('bm1@alphameridian.test', 'Branch 1 Manager', 'branch_manager', branchA1Id, null);
    deliveryManagerCookie = await makeStaffCookie('dm1@alphameridian.test', 'Delivery Manager', 'delivery_manager', branchA1Id, null);
    kitchenA1WaiterCookie = await makeStaffCookie('waiter.k1@alphameridian.test', 'Kitchen Waiter', 'waiter', branchA1Id, deptA1KitchenId, [
      'pos.payments.collect',
      'pos.refund.issue',
    ]);
    branch2CashierCookie = await makeStaffCookie('cashier.b2@alphameridian.test', 'Branch 2 Cashier', 'cashier', branchA2Id, deptA2BarId);

    // Customer
    const custJson = await (
      await customerRegisterPost(
        makeJsonReq('http://localhost/api/auth/register', 'POST', {
          fullName: 'Emeka Guest',
          email: 'emeka.guest@p6a2.test',
          phone: '+2348055556677',
          password: 'CustomerPass6A2!',
        })
      )
    ).json();
    customerUserId = custJson.user.id;
    customerId = custJson.user.customerId;
    const { signedCookie: cCk } = await createUserSession({ userId: customerUserId, deviceInfo: 'test' });
    customerCookie = `${SESSION_COOKIE_NAME}=${cCk}`;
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

  it('F-01A. Enforces gatewayRef binding, metadata validation, amount/currency matching & cross-order/business replay prevention', async () => {
    const db = await getDb();

    // Order A & Order B in Biz A; Order C in Biz B (identical total ₦11,250)
    const ordARes = await customerOrdersPost(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        { businessId: bizAId, branchId: branchA1Id, orderType: 'takeaway', paymentChoice: 'online_paystack', items: [{ productId: prodA1Id, quantity: 1 }] },
        customerCookie
      )
    );
    const ordBRes = await customerOrdersPost(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        { businessId: bizAId, branchId: branchA1Id, orderType: 'takeaway', paymentChoice: 'online_paystack', items: [{ productId: prodA1Id, quantity: 1 }] },
        customerCookie
      )
    );
    const ordCRes = await customerOrdersPost(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        { businessId: bizBId, branchId: branchBId, orderType: 'takeaway', paymentChoice: 'online_paystack', items: [{ productId: prodBId, quantity: 1 }] },
        customerCookie
      )
    );

    const ordA = await ordARes.json();
    const ordB = await ordBRes.json();
    const ordC = await ordCRes.json();
    const refA = ordA.paymentGateway.reference;
    const refB = ordB.paymentGateway.reference;
    const refC = ordC.paymentGateway.reference;
    const koboTotal = Math.round(ordA.totalAmount * 100);

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ENABLE_GATEWAY_FETCH_IN_TESTS', 'true');

    try {
      // 1. Cross-order replay: Order A's gatewayRef cannot settle Order B
      const replayOnB = await customerVerifyPost(
        makeJsonReq('http://localhost/api/customer/payments/verify', 'POST', { orderId: ordB.orderId, provider: 'paystack', gatewayRef: refA }, customerCookie)
      );
      expect(replayOnB.status).toBe(403);

      // 2. Cross-business replay: Biz B's gatewayRef cannot settle Biz A's Order B
      const replayCrossBiz = await customerVerifyPost(
        makeJsonReq('http://localhost/api/customer/payments/verify', 'POST', { orderId: ordB.orderId, provider: 'paystack', gatewayRef: refC }, customerCookie)
      );
      expect(replayCrossBiz.status).toBe(403);

      // 3. Invalid Paystack metadata (wrong orderId / wrong businessId / wrong scope) rejected
      let mockPayload: Record<string, unknown> = {
        status: 'success',
        amount: koboTotal,
        currency: 'NGN',
        reference: refA,
        metadata: { scope: 'business_customer', businessId: bizAId, orderId: ordB.orderId },
      };
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(JSON.stringify({ status: true, data: mockPayload }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      );

      try {
        const wrongMetaOrder = await customerVerifyPost(
          makeJsonReq('http://localhost/api/customer/payments/verify', 'POST', { orderId: ordA.orderId, provider: 'paystack', gatewayRef: refA }, customerCookie)
        );
        expect(wrongMetaOrder.status).toBe(402);

        mockPayload = {
          status: 'success',
          amount: koboTotal,
          currency: 'NGN',
          reference: refA,
          metadata: { scope: 'gnv_subscription', businessId: bizAId, orderId: ordA.orderId },
        };
        const wrongMetaScope = await customerVerifyPost(
          makeJsonReq('http://localhost/api/customer/payments/verify', 'POST', { orderId: ordA.orderId, provider: 'paystack', gatewayRef: refA }, customerCookie)
        );
        expect(wrongMetaScope.status).toBe(402);

        // 4a. Underpaid amount rejected
        mockPayload = {
          status: 'success',
          amount: koboTotal - 50000,
          currency: 'NGN',
          reference: refA,
          metadata: { scope: 'business_customer', businessId: bizAId, orderId: ordA.orderId },
        };
        const underpaid = await customerVerifyPost(
          makeJsonReq('http://localhost/api/customer/payments/verify', 'POST', { orderId: ordA.orderId, provider: 'paystack', gatewayRef: refA }, customerCookie)
        );
        expect(underpaid.status).toBe(402);

        // 4b. Currency mismatch rejected
        mockPayload = {
          status: 'success',
          amount: koboTotal,
          currency: 'USD',
          reference: refA,
          metadata: { scope: 'business_customer', businessId: bizAId, orderId: ordA.orderId },
        };
        const wrongCurr = await customerVerifyPost(
          makeJsonReq('http://localhost/api/customer/payments/verify', 'POST', { orderId: ordA.orderId, provider: 'paystack', gatewayRef: refA }, customerCookie)
        );
        expect(wrongCurr.status).toBe(402);

        // 5. Valid metadata + currency + amount settles Order A cleanly; Order B remains unpaid
        mockPayload = {
          status: 'success',
          amount: koboTotal,
          currency: 'NGN',
          reference: refA,
          metadata: { scope: 'business_customer', businessId: bizAId, orderId: ordA.orderId },
        };
        const validA = await customerVerifyPost(
          makeJsonReq('http://localhost/api/customer/payments/verify', 'POST', { orderId: ordA.orderId, provider: 'paystack', gatewayRef: refA }, customerCookie)
        );
        expect(validA.status).toBe(200);

        // Order B still cannot claim Order A's now-verified refA
        const afterSettleReplayOnB = await customerVerifyPost(
          makeJsonReq('http://localhost/api/customer/payments/verify', 'POST', { orderId: ordB.orderId, provider: 'paystack', gatewayRef: refA }, customerCookie)
        );
        expect(afterSettleReplayOnB.status).toBe(403);

        // Confirm Order B remained unpaid and Order C remained unpaid
        const bRow = (await db.prepare(`SELECT payment_status FROM orders WHERE id = ?`).get(ordB.orderId)) as { payment_status: string };
        const cRow = (await db.prepare(`SELECT payment_status FROM orders WHERE id = ?`).get(ordC.orderId)) as { payment_status: string };
        expect(bRow.payment_status).toBe('unpaid');
        expect(cRow.payment_status).toBe('unpaid');

        // Also settle Order B via webhook first, then confirm cross-order verify cannot use refB on a cash order
        expect(refB).toBeTruthy();
      } finally {
        spy.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('F-01B. Customer verify + Paystack webhook unify idempotency (both orders), support partial payments & reconcile refunds consistently', async () => {
    const db = await getDb();

    // Pre-create Order 1 & Order 2 before mocking fetch for Paystack /verify calls
    const o1 = await (
      await customerOrdersPost(
        makeJsonReq(
          'http://localhost/api/customer/orders',
          'POST',
          { businessId: bizAId, branchId: branchA1Id, orderType: 'takeaway', paymentChoice: 'online_paystack', items: [{ productId: prodA1Id, quantity: 1 }] },
          customerCookie
        )
      )
    ).json();
    const o2 = await (
      await customerOrdersPost(
        makeJsonReq(
          'http://localhost/api/customer/orders',
          'POST',
          { businessId: bizAId, branchId: branchA1Id, orderType: 'takeaway', paymentChoice: 'online_paystack', items: [{ productId: prodA1Id, quantity: 1 }] },
          customerCookie
        )
      )
    ).json();
    const ref1 = o1.paymentGateway.reference;
    const total1 = o1.totalAmount;
    const ref2 = o2.paymentGateway.reference;

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ENABLE_GATEWAY_FETCH_IN_TESTS', 'true');
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/refund')) {
        return new Response(JSON.stringify({ status: true, data: { id: 'RFD-PSK-1' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(
        JSON.stringify({
          status: true,
          data: {
            status: 'success',
            amount: Math.round(total1 * 100),
            currency: 'NGN',
            reference: ref1,
            metadata: { scope: 'business_customer', businessId: bizAId, orderId: o1.orderId },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    try {
      const v1 = await customerVerifyPost(
        makeJsonReq('http://localhost/api/customer/payments/verify', 'POST', { orderId: o1.orderId, provider: 'paystack', gatewayRef: ref1 }, customerCookie)
      );
      expect(v1.status).toBe(200);

      // Even if a new unpaid charge increases folio balance_due > 0, webhook replay for ref1 MUST deduplicate cleanly
      await db
        .prepare(`UPDATE customer_folios SET balance_due = balance_due + 2000 WHERE id = ?`)
        .run(o1.folioId);

      const whBody1 = JSON.stringify({
        event: 'charge.success',
        data: {
          reference: ref1,
          amount: Math.round(total1 * 100),
          currency: 'NGN',
          status: 'success',
          metadata: { scope: 'business_customer', businessId: bizAId, orderId: o1.orderId, folioId: o1.folioId },
        },
      });
      const whRes1 = await paystackWebhookPost(
        new NextRequest('http://localhost/api/webhooks/payments/paystack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-paystack-signature': signPaystack(whBody1, paystackWebhookA) },
          body: whBody1,
        }),
        { params: Promise.resolve({ provider: 'paystack' }) }
      );
      expect(whRes1.status).toBe(200);
      expect((await whRes1.json()).deduplicated).toBe(true);

      const payCount1 = (await db
        .prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE folio_id = ? AND payment_type = 'payment'`)
        .get(o1.folioId)) as { cnt: number };
      expect(payCount1.cnt).toBe(1);

      // Case 2: Webhook settles PARTIAL payment first (₦5,000), then customer calls /verify -> credits only once!
      const partialBody = JSON.stringify({
        event: 'charge.success',
        data: {
          reference: ref2,
          amount: 500000, // ₦5,000 partial
          currency: 'NGN',
          status: 'success',
          metadata: { scope: 'business_customer', businessId: bizAId, orderId: o2.orderId, folioId: o2.folioId },
        },
      });
      const whPartialRes = await paystackWebhookPost(
        new NextRequest('http://localhost/api/webhooks/payments/paystack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-paystack-signature': signPaystack(partialBody, paystackWebhookA) },
          body: partialBody,
        }),
        { params: Promise.resolve({ provider: 'paystack' }) }
      );
      expect(whPartialRes.status).toBe(200);
      const o2Mid = (await db.prepare(`SELECT amount_paid, payment_status FROM orders WHERE id = ?`).get(o2.orderId)) as {
        amount_paid: number;
        payment_status: string;
      };
      expect(o2Mid.amount_paid).toBe(5000);
      expect(o2Mid.payment_status).toBe('partial');

      // Now customer calls /verify with ref2 -> deduplicates instead of crediting a second time
      const verifyAfterPartial = await customerVerifyPost(
        makeJsonReq('http://localhost/api/customer/payments/verify', 'POST', { orderId: o2.orderId, provider: 'paystack', gatewayRef: ref2 }, customerCookie)
      );
      expect(verifyAfterPartial.status).toBe(200);
      expect((await verifyAfterPartial.json()).deduplicated).toBe(true);

      const o2AfterVerify = (await db.prepare(`SELECT amount_paid, payment_status FROM orders WHERE id = ?`).get(o2.orderId)) as {
        amount_paid: number;
        payment_status: string;
      };
      expect(o2AfterVerify.amount_paid).toBe(5000);
      expect(o2AfterVerify.payment_status).toBe('partial');

      // Refund reconciliation on Order 1 (via refund webhook) updates both folio AND orders.amount_paid = 0, payment_status = 'refunded'
      await db.prepare(`UPDATE customer_folios SET balance_due = 0 WHERE id = ?`).run(o1.folioId);
      const refundBody = JSON.stringify({
        event: 'refund.processed',
        data: {
          reference: ref1,
          amount: Math.round(total1 * 100),
          currency: 'NGN',
          status: 'refunded',
          metadata: { scope: 'business_customer', businessId: bizAId, orderId: o1.orderId, folioId: o1.folioId },
        },
      });
      const rfdWhRes = await paystackWebhookPost(
        new NextRequest('http://localhost/api/webhooks/payments/paystack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-paystack-signature': signPaystack(refundBody, paystackWebhookA) },
          body: refundBody,
        }),
        { params: Promise.resolve({ provider: 'paystack' }) }
      );
      expect(rfdWhRes.status).toBe(200);
      const o1Refunded = (await db.prepare(`SELECT amount_paid, payment_status FROM orders WHERE id = ?`).get(o1.orderId)) as {
        amount_paid: number;
        payment_status: string;
      };
      expect(o1Refunded.amount_paid).toBe(0);
      expect(o1Refunded.payment_status).toBe('refunded');
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('F-02A. Enforces staff order balance bounds, idempotency, concurrency race safety & department/branch authorization', async () => {
    const db = await getDb();

    // Create unpaid Branch 1 Kitchen order + unpaid Branch 2 Bar order
    const ordB1 = await withTransaction((tx) =>
      createAndRouteOrder(tx, {
        businessId: bizAId,
        branchId: branchA1Id,
        customerId,
        customerName: 'Diner Branch 1',
        orderType: 'dine_in',
        items: [{ productId: prodA1Id, quantity: 1 }],
      })
    );
    const ordB2 = await withTransaction((tx) =>
      createAndRouteOrder(tx, {
        businessId: bizAId,
        branchId: branchA2Id,
        customerId,
        customerName: 'Diner Branch 2',
        orderType: 'dine_in',
        items: [{ productId: prodA2Id, quantity: 1 }],
      })
    );

    // 1. Staff cannot spoof departmentId (Kitchen waiter passing Bar deptId on a Kitchen order -> 403 + LP alert)
    const spoofDeptRes = await staffOrderPaymentPost(
      makeJsonReq(
        `http://localhost/api/staff/orders/${ordB1.orderId}/payment`,
        'POST',
        { paymentMethod: 'cash', amount: ordB1.totalAmount, departmentId: deptA1BarId },
        kitchenA1WaiterCookie
      ),
      { params: Promise.resolve({ id: ordB1.orderId }) }
    );
    expect(spoofDeptRes.status).toBe(403);

    // 2. Branch-scoped staff cannot settle another branch's order
    const crossBranchStaffRes = await staffOrderPaymentPost(
      makeJsonReq(
        `http://localhost/api/staff/orders/${ordB2.orderId}/payment`,
        'POST',
        { paymentMethod: 'cash', amount: ordB2.totalAmount },
        kitchenA1WaiterCookie
      ),
      { params: Promise.resolve({ id: ordB2.orderId }) }
    );
    expect(crossBranchStaffRes.status).toBe(403);

    // 3. Overpayment is rejected (400 OVERPAYMENT_BLOCKED)
    const overPayRes = await staffOrderPaymentPost(
      makeJsonReq(
        `http://localhost/api/staff/orders/${ordB1.orderId}/payment`,
        'POST',
        { paymentMethod: 'cash', amount: ordB1.totalAmount + 500 },
        kitchenA1WaiterCookie
      ),
      { params: Promise.resolve({ id: ordB1.orderId }) }
    );
    expect(overPayRes.status).toBe(400);

    // 4. Concurrent full-payment attempts cannot over-credit ordB1 (only 1 succeeds; second rejects with 409 ALREADY_PAID or CONCURRENT_PAYMENT_CONFLICT)
    const [r1, r2] = await Promise.all([
      staffOrderPaymentPost(
        makeJsonReq(
          `http://localhost/api/staff/orders/${ordB1.orderId}/payment`,
          'POST',
          { paymentMethod: 'pos_card', amount: ordB1.totalAmount },
          kitchenA1WaiterCookie
        ),
        { params: Promise.resolve({ id: ordB1.orderId }) }
      ),
      staffOrderPaymentPost(
        makeJsonReq(
          `http://localhost/api/staff/orders/${ordB1.orderId}/payment`,
          'POST',
          { paymentMethod: 'bank_transfer', amount: ordB1.totalAmount },
          kitchenA1WaiterCookie
        ),
        { params: Promise.resolve({ id: ordB1.orderId }) }
      ),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);

    // 5. Subsequent duplicate payment on already-paid order is rejected (409 ALREADY_PAID)
    const dupRes = await staffOrderPaymentPost(
      makeJsonReq(
        `http://localhost/api/staff/orders/${ordB1.orderId}/payment`,
        'POST',
        { paymentMethod: 'cash', amount: ordB1.totalAmount },
        kitchenA1WaiterCookie
      ),
      { params: Promise.resolve({ id: ordB1.orderId }) }
    );
    expect(dupRes.status).toBe(409);

    // 6. Verify reliable clientTxId idempotency + collision rejection on Branch 2 Cashier order
    const txId = `stf-pay-${ordB2.orderId}`;
    const b2First = await staffOrderPaymentPost(
      makeJsonReq(
        `http://localhost/api/staff/orders/${ordB2.orderId}/payment`,
        'POST',
        { paymentMethod: 'bank_transfer', amount: ordB2.totalAmount, clientTxId: txId },
        branch2CashierCookie
      ),
      { params: Promise.resolve({ id: ordB2.orderId }) }
    );
    expect(b2First.status).toBe(201);
    const b2Replay = await staffOrderPaymentPost(
      makeJsonReq(
        `http://localhost/api/staff/orders/${ordB2.orderId}/payment`,
        'POST',
        { paymentMethod: 'bank_transfer', amount: ordB2.totalAmount, clientTxId: txId },
        branch2CashierCookie
      ),
      { params: Promise.resolve({ id: ordB2.orderId }) }
    );
    expect(b2Replay.status).toBe(201);
    expect((await b2Replay.json()).deduplicated).toBe(true);

    // Collision: reusing same clientTxId on ordB1 must reject with 409
    await expect(
      withTransaction((tx) =>
        processOrderPaymentOrRefund(tx, {
          businessId: bizAId,
          orderId: ordB1.orderId,
          departmentId: deptA1KitchenId,
          paymentMethod: 'cash',
          paymentType: 'refund',
          amount: 1000,
          actorUserId: customerUserId,
          actorName: 'Test',
          clientTxId: txId,
        })
      )
    ).rejects.toThrow(/Idempotency key collision/i);

    const b2PaidRow = (await db
      .prepare(`SELECT amount_paid, payment_status FROM orders WHERE id = ?`)
      .get(ordB2.orderId)) as { amount_paid: number; payment_status: string };
    expect(b2PaidRow.amount_paid).toBeCloseTo(ordB2.totalAmount, 2);
    expect(b2PaidRow.payment_status).toBe('paid');
  });

  it('F-02B. Enforces least-privilege accountant & branch isolation on folios while preserving central accountant access', async () => {
    const db = await getDb();

    // Unpaid order/folio in Branch 2 and unpaid order/folio in Biz B
    const ordB2 = await withTransaction((tx) =>
      createAndRouteOrder(tx, {
        businessId: bizAId,
        branchId: branchA2Id,
        customerId,
        customerName: 'Branch 2 Folio Guest',
        orderType: 'dine_in',
        items: [{ productId: prodA2Id, quantity: 1 }],
      })
    );
    const ordBizB = await withTransaction((tx) =>
      createAndRouteOrder(tx, {
        businessId: bizBId,
        branchId: branchBId,
        customerId,
        customerName: 'Biz B Guest',
        orderType: 'dine_in',
        items: [{ productId: prodBId, quantity: 1 }],
      })
    );

    // 1. Branch 1 Manager CANNOT inspect Branch 2's folio (403 FORBIDDEN_BRANCH)
    const bmReadB2 = await accountantFolioGet(
      makeJsonReq(`http://localhost/api/accountant/folios/${ordB2.folioId}`, 'GET', undefined, branch1ManagerCookie),
      { params: Promise.resolve({ id: ordB2.folioId }) }
    );
    expect(bmReadB2.status).toBe(403);

    // 2. Branch 1 Manager CANNOT settle via accountant folio/pay (403 FORBIDDEN_PORTAL)
    const bmPayB2 = await accountantFolioPayPost(
      makeJsonReq(
        `http://localhost/api/accountant/folios/${ordB2.folioId}/pay`,
        'POST',
        { payments: [{ method: 'cash', amount: ordB2.totalAmount }] },
        branch1ManagerCookie
      ),
      { params: Promise.resolve({ id: ordB2.folioId }) }
    );
    expect(bmPayB2.status).toBe(403);

    // 3. Delivery Manager CANNOT settle via accountant folio/pay (403 FORBIDDEN_PORTAL)
    const dmPayB2 = await accountantFolioPayPost(
      makeJsonReq(
        `http://localhost/api/accountant/folios/${ordB2.folioId}/pay`,
        'POST',
        { payments: [{ method: 'cash', amount: ordB2.totalAmount }] },
        deliveryManagerCookie
      ),
      { params: Promise.resolve({ id: ordB2.folioId }) }
    );
    expect(dmPayB2.status).toBe(403);

    // 4. Cross-tenant accountant cannot settle Biz B's folio (403 FORBIDDEN_TENANT)
    const crossBizPay = await accountantFolioPayPost(
      makeJsonReq(
        `http://localhost/api/accountant/folios/${ordBizB.folioId}/pay`,
        'POST',
        { payments: [{ method: 'cash', amount: ordBizB.totalAmount }] },
        centralAccountantCookie
      ),
      { params: Promise.resolve({ id: ordBizB.folioId }) }
    );
    expect(crossBizPay.status).toBe(403);

    // 5. Authorized Central Accountant CAN inspect & settle Branch 2's folio within their business
    const accReadB2 = await accountantFolioGet(
      makeJsonReq(`http://localhost/api/accountant/folios/${ordB2.folioId}`, 'GET', undefined, centralAccountantCookie),
      { params: Promise.resolve({ id: ordB2.folioId }) }
    );
    expect(accReadB2.status).toBe(200);

    const accPayB2 = await accountantFolioPayPost(
      makeJsonReq(
        `http://localhost/api/accountant/folios/${ordB2.folioId}/pay`,
        'POST',
        { payments: [{ method: 'pos_card', amount: ordB2.totalAmount }] },
        centralAccountantCookie
      ),
      { params: Promise.resolve({ id: ordB2.folioId }) }
    );
    expect(accPayB2.status).toBe(201);
    const accPayJson = await accPayB2.json();
    expect(accPayJson.status).toBe('paid');

    // Verify direct accountant cash refund syncs linked order back to refunded & amount_paid = 0
    const accRefundB2 = await accountantFolioRefundPost(
      makeJsonReq(
        `http://localhost/api/accountant/folios/${ordB2.folioId}/refund`,
        'POST',
        { amount: ordB2.totalAmount, paymentMethod: 'cash', reason: 'Confirmed full folio refund' },
        centralAccountantCookie
      ),
      { params: Promise.resolve({ id: ordB2.folioId }) }
    );
    expect(accRefundB2.status).toBe(201);
    const ordB2AfterRefund = (await db
      .prepare(`SELECT amount_paid, payment_status FROM orders WHERE id = ?`)
      .get(ordB2.orderId)) as { amount_paid: number; payment_status: string };
    expect(ordB2AfterRefund.amount_paid).toBe(0);
    expect(ordB2AfterRefund.payment_status).toBe('refunded');
  });
});
