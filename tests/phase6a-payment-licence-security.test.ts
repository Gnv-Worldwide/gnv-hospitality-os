import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase6a-sec-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'phase6a-test-strong-auth-secret-32chars';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { encryptSecret } from '@/lib/auth/crypto';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import {
  computeLicenceVerificationHash,
  issueOrUpdateLicenceForSubscription,
  verifyBusinessLicenceServerSide,
} from '@/lib/saas/licensing';
import { createSubscriptionInvoice } from '@/lib/saas/subscriptions';
import { POST as businessesRegisterPost } from '@/app/api/businesses/register/route';
import { POST as customerRegisterPost } from '@/app/api/auth/register/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as managerSubscriptionPost } from '@/app/api/manager/subscription/route';
import { POST as accountantFolioRefundPost } from '@/app/api/accountant/folios/[id]/refund/route';
import { POST as publicQrOrderPost } from '@/app/api/public/qr/order/route';
import { POST as staffOrderPaymentPost } from '@/app/api/staff/orders/[id]/payment/route';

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

describe('Phase 6A Security Remediation: F-01, F-02 & F-07', () => {
  let bizId = '';
  let branchId = '';
  let deptId = '';
  let ceoCookie = '';
  let staffUserId = '';
  let waiterCookie = '';
  let customerCookie = '';
  let qrTableToken = '';
  let menuProductId = '';

  const livePaystackKey = 'sk_live_phase6a_real_merchant_key_9988776655';
  const livePlatformKey = 'sk_live_gnv_platform_real_key_1122334455';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const regHttp = await businessesRegisterPost(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Phase 6A Royal Kitchen',
        category: 'Restaurants',
        address: '14 Aminu Kano Crescent',
        city: 'Abuja',
        state: 'FCT',
        ownerName: 'Adaeze Phase6A',
        ownerEmail: 'ceo@phase6akitchen.test',
        ownerPhone: '+2348091112200',
        ownerPassword: 'StrongPassword6A!',
        ownerDateOfBirth: '1988-05-14',
        startMode: 'trial',
        requireEmailVerification: false,
      })
    );
    expect(regHttp.status).toBe(201);
    const regBiz = await regHttp.json();
    bizId = regBiz.business.id;
    branchId = regBiz.business.primaryBranchId;

    const ceoUser = (await db
      .prepare(`SELECT id FROM users WHERE email = ?`)
      .get('ceo@phase6akitchen.test')) as { id: string };
    const { signedCookie: ceoCk } = await createUserSession({
      userId: ceoUser.id,
      businessId: bizId,
      branchId,
      deviceInfo: 'test',
    });
    ceoCookie = `${SESSION_COOKIE_NAME}=${ceoCk}`;

    const deptRow = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`)
      .get(bizId)) as { id: string };
    deptId = deptRow.id;

    // Seed QR table
    const tableId = newId('tbl');
    qrTableToken = `qr-p6a-${crypto.randomBytes(6).toString('hex')}`;
    await db
      .prepare(
        `INSERT INTO tables (id, business_id, branch_id, table_number, zone, capacity, qr_token)
         VALUES (?, ?, ?, 'T12', 'Main Dining', 4, ?)`
      )
      .run(tableId, bizId, branchId, qrTableToken);

    // Seed waiter/cashier user with POS_PAYMENTS_COLLECT permission
    staffUserId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, email, full_name, password_hash, portal_type, email_verified)
         VALUES (?, 'cashier@phase6akitchen.test', 'Chuka Cashier', 'hash', 'staff', 1)`
      )
      .run(staffUserId);
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, employee_code, role, permissions_json, status)
         VALUES (?, ?, ?, ?, ?, 'EMP-P6A', 'waiter', '["pos.payments.collect","orders.view"]', 'active')`
      )
      .run(newId('emp'), staffUserId, bizId, branchId, deptId);
    const { signedCookie: wCk } = await createUserSession({ userId: staffUserId, deviceInfo: 'test' });
    waiterCookie = `${SESSION_COOKIE_NAME}=${wCk}`;

    // Seed active product
    menuProductId = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Abuja Flame Grilled Fish', 'P6A-FG-01', 'prepared_food', 'plate', 2500, 8500, 50, 50, 1)`
      )
      .run(menuProductId, bizId, branchId, deptId);

    // Register verified customer
    const custRes = await customerRegisterPost(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Tunde Buyer',
        email: 'tunde.buyer@phase6a.test',
        phone: '+2348034445566',
        password: 'BuyerPassword6A!',
      })
    );
    const custJson = await custRes.json();
    const { signedCookie: cCk } = await createUserSession({ userId: custJson.user.id, deviceInfo: 'test' });
    customerCookie = `${SESSION_COOKIE_NAME}=${cCk}`;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1 & 2 (F-01). Missing live credentials fail closed and confirmSandbox: true cannot bypass Paystack verification in production', async () => {
    const db = await getDb();

    // Create unpaid online Paystack order while business has NO configured Paystack secret
    const ordRes = await customerOrdersPost(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizId,
          branchId,
          orderType: 'takeaway',
          paymentChoice: 'online_paystack',
          items: [{ productId: menuProductId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(ordRes.status).toBe(201);
    const ord = await ordRes.json();
    const ordRow = (await db.prepare(`SELECT gateway_ref, folio_id FROM orders WHERE id = ?`).get(ord.orderId)) as {
      gateway_ref: string;
      folio_id: string;
    };

    // Simulate production environment with missing credentials + malicious confirmSandbox: true
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const noCredVerifyRes = await customerVerifyPost(
        makeJsonReq(
          'http://localhost/api/customer/payments/verify',
          'POST',
          {
            orderId: ord.orderId,
            provider: 'paystack',
            gatewayRef: ordRow.gateway_ref,
            confirmSandbox: true,
          },
          customerCookie
        )
      );
      expect(noCredVerifyRes.status).toBe(503);
      const afterNoCred = (await db
        .prepare(`SELECT payment_status, amount_paid FROM orders WHERE id = ?`)
        .get(ord.orderId)) as { payment_status: string; amount_paid: number };
      expect(afterNoCred.payment_status).toBe('unpaid');
      expect(afterNoCred.amount_paid).toBe(0);

      // Now configure real LIVE Paystack credentials for the business
      await db
        .prepare(
          `INSERT INTO payment_provider_configs
           (id, business_id, provider, public_key, secret_key_encrypted, is_enabled, mode, connection_status)
           VALUES (?, ?, 'paystack', 'pk_live_phase6a_123456', ?, 1, 'live', 'verified')`
        )
        .run(newId('ppc'), bizId, encryptSecret(livePaystackKey));

      // Verify that confirmSandbox: true STILL calls api.paystack.co and never auto-verifies
      const seenVerifyUrls: string[] = [];
      const seenVerifyAuths: string[] = [];
      vi.stubEnv('ENABLE_GATEWAY_FETCH_IN_TESTS', 'true');
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        seenVerifyUrls.push(url);
        seenVerifyAuths.push(String((init?.headers as Record<string, string>)?.Authorization || ''));
        return new Response(
          JSON.stringify({ status: true, data: { status: 'failed', amount: 0, currency: 'NGN', reference: ordRow.gateway_ref } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      try {
        const bypassAttemptRes = await customerVerifyPost(
          makeJsonReq(
            'http://localhost/api/customer/payments/verify',
            'POST',
            {
              orderId: ord.orderId,
              provider: 'paystack',
              gatewayRef: ordRow.gateway_ref,
              confirmSandbox: true,
            },
            customerCookie
          )
        );
        // Test 3 (F-01): Invalid/declined Paystack response rejects payment (402) and keeps order unpaid
        expect(bypassAttemptRes.status).toBe(402);
        expect(seenVerifyUrls).toEqual([
          `https://api.paystack.co/transaction/verify/${encodeURIComponent(ordRow.gateway_ref)}`,
        ]);
        expect(seenVerifyAuths[0]).toBe(`Bearer ${livePaystackKey}`);
        const stillUnpaid = (await db
          .prepare(`SELECT payment_status, amount_paid FROM orders WHERE id = ?`)
          .get(ord.orderId)) as { payment_status: string; amount_paid: number };
        expect(stillUnpaid.payment_status).toBe('unpaid');
        expect(stillUnpaid.amount_paid).toBe(0);
      } finally {
        fetchSpy.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('1b & 2b (F-01). confirmSandbox: true cannot bypass GNV subscription Paystack verification in production', async () => {
    const db = await getDb();
    const inv = await createSubscriptionInvoice(db, {
      businessId: bizId,
      planCodeOrId: 'professional',
      billingAction: 'upgrade',
      actorUserId: null,
      actorName: 'Phase 6A Test',
    });

    vi.stubEnv('NODE_ENV', 'production');
    try {
      // Initiate platform Paystack checkout with live GNV key configured
      vi.stubEnv('GNV_PAYSTACK_SECRET_KEY', livePlatformKey);
      vi.stubEnv('PAYSTACK_MODE', 'live');
      vi.stubEnv('ENABLE_GATEWAY_FETCH_IN_TESTS', 'true');

      const initFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/transaction/initialize')) {
          return new Response(
            JSON.stringify({
              status: true,
              data: {
                authorization_url: 'https://checkout.paystack.com/gnv-sub-live-check',
                reference: 'GNV-SUB-LIVE-REF',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({ status: true, data: { status: 'abandoned', amount: 0, currency: 'NGN' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      try {
        const initRes = await managerSubscriptionPost(
          makeJsonReq(
            'http://localhost/api/manager/subscription',
            'POST',
            { action: 'initiate_gateway', invoiceId: inv.id, provider: 'paystack' },
            ceoCookie
          )
        );
        expect(initRes.status).toBe(200);
        const paymentRef = (await initRes.json()).payment.paymentRef;

        // Attack attempt: send confirmSandbox: true & simulatedSuccess: true to activate subscription free
        const verifyRes = await managerSubscriptionPost(
          makeJsonReq(
            'http://localhost/api/manager/subscription',
            'POST',
            {
              action: 'verify_gateway',
              paymentRef,
              confirmSandbox: true,
              simulatedSuccess: true,
            },
            ceoCookie
          )
        );
        const verifyJson = await verifyRes.json();
        expect(verifyJson.verified).toBe(false);

        const payRow = (await db
          .prepare(`SELECT status FROM subscription_payments WHERE payment_ref = ?`)
          .get(paymentRef)) as { status: string };
        expect(payRow.status).not.toBe('paid');
      } finally {
        initFetchSpy.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('4 (F-01). Invalid Paystack refund verification cannot create a successful folio refund', async () => {
    const db = await getDb();

    // Create order + settle via real mocked Paystack verification so folio has total_paid > 0
    const ordRes = await customerOrdersPost(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizId,
          branchId,
          orderType: 'takeaway',
          paymentChoice: 'online_paystack',
          items: [{ productId: menuProductId, quantity: 1 }],
        },
        customerCookie
      )
    );
    const ord = await ordRes.json();
    const ordRow = (await db
      .prepare(`SELECT gateway_ref, folio_id, total_amount FROM orders WHERE id = ?`)
      .get(ord.orderId)) as { gateway_ref: string; folio_id: string; total_amount: number };

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ENABLE_GATEWAY_FETCH_IN_TESTS', 'true');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/transaction/verify/')) {
        return new Response(
          JSON.stringify({
            status: true,
            data: {
              status: 'success',
              amount: Math.round(ordRow.total_amount * 100),
              currency: 'NGN',
              reference: ordRow.gateway_ref,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      // Paystack /refund fails (HTTP 400 from Paystack)
      return new Response(
        JSON.stringify({ status: false, message: 'Transaction not eligible for refund' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    });

    try {
      const paidVerifyRes = await customerVerifyPost(
        makeJsonReq(
          'http://localhost/api/customer/payments/verify',
          'POST',
          { orderId: ord.orderId, provider: 'paystack', gatewayRef: ordRow.gateway_ref },
          customerCookie
        )
      );
      expect(paidVerifyRes.status).toBe(200);

      // Now try refund with confirmSandbox: true while Paystack /refund returns failure
      const refundRes = await accountantFolioRefundPost(
        makeJsonReq(
          `http://localhost/api/accountant/folios/${ordRow.folio_id}/refund`,
          'POST',
          {
            amount: ordRow.total_amount,
            paymentMethod: 'paystack',
            originalReference: ordRow.gateway_ref,
            reason: 'Test failed gateway refund',
            confirmSandbox: true,
          },
          ceoCookie
        ),
        { params: Promise.resolve({ id: ordRow.folio_id }) }
      );
      expect(refundRes.status).toBe(502);

      const folioAfter = (await db
        .prepare(`SELECT total_paid FROM customer_folios WHERE id = ?`)
        .get(ordRow.folio_id)) as { total_paid: number };
      expect(folioAfter.total_paid).toBeCloseTo(ordRow.total_amount, 2);

      const refundRows = (await db
        .prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE folio_id = ? AND payment_type = 'refund'`)
        .get(ordRow.folio_id)) as { cnt: number };
      expect(refundRows.cnt).toBe(0);
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('5 & 6 (F-02). Public QR bank_transfer and pos_card orders cannot self-settle with payNow: true; authorized staff payment still works', async () => {
    const db = await getDb();

    for (const method of ['bank_transfer', 'pos_card', 'cash'] as const) {
      const qrRes = await publicQrOrderPost(
        makeJsonReq('http://localhost/api/public/qr/order', 'POST', {
          qrToken: qrTableToken,
          guestName: `QR Spoof ${method}`,
          paymentMethod: method,
          payNow: true,
          items: [{ productId: menuProductId, quantity: 1 }],
        })
      );
      expect(qrRes.status).toBe(201);
      const qrJson = await qrRes.json();
      expect(qrJson.amountPaid).toBe(0);

      const ordRow = (await db
        .prepare(`SELECT id, amount_paid, payment_status, total_amount, folio_id FROM orders WHERE id = ?`)
        .get(qrJson.orderId)) as {
        id: string;
        amount_paid: number;
        payment_status: string;
        total_amount: number;
        folio_id: string;
      };
      expect(ordRow.payment_status).toBe('unpaid');
      expect(ordRow.amount_paid).toBe(0);

      const payCount = (await db
        .prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE order_id = ?`)
        .get(ordRow.id)) as { cnt: number };
      expect(payCount.cnt).toBe(0);

      // Test 6: Authorized staff confirms the bank_transfer / pos_card / cash payment cleanly
      const staffPayRes = await staffOrderPaymentPost(
        makeJsonReq(
          `http://localhost/api/staff/orders/${ordRow.id}/payment`,
          'POST',
          {
            paymentMethod: method,
            paymentType: 'payment',
            amount: ordRow.total_amount,
            departmentId: deptId,
          },
          waiterCookie
        ),
        { params: Promise.resolve({ id: ordRow.id }) }
      );
      expect(staffPayRes.status).toBe(201);
      const staffPayJson = await staffPayRes.json();
      expect(staffPayJson.paymentStatus).toBe('paid');
      expect(staffPayJson.newAmountPaid).toBeCloseTo(ordRow.total_amount, 2);
    }
  });

  it('7 & 8 (F-07). Missing/weak production licence signing secret fails closed, while valid & rotated licences verify cleanly', async () => {
    const db = await getDb();

    // Missing/weak secrets in production fail closed (without fallback secret)
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('LICENCE_SIGNING_SECRET', '');
    vi.stubEnv('AUTH_SECRET', '');
    try {
      expect(() =>
        computeLicenceVerificationHash({
          businessId: bizId,
          subscriptionId: 'sub_test',
          licenceNumber: 'GNV-HM-2026-99999',
          expiresAt: '2027-12-23T00:00:00.000Z',
          authorizedStaff: 50,
          authorizedBranches: 10,
        })
      ).toThrow(/SECURITY ERROR/i);

      await expect(verifyBusinessLicenceServerSide(db, bizId)).rejects.toThrow(/SECURITY ERROR/i);

      // Setting weak placeholder fails closed too
      vi.stubEnv('LICENCE_SIGNING_SECRET', 'gnv-hospitality-licence-signing-key-change-in-production');
      expect(() =>
        computeLicenceVerificationHash({
          businessId: bizId,
          subscriptionId: 'sub_test',
          licenceNumber: 'GNV-HM-2026-99999',
          expiresAt: '2027-12-23T00:00:00.000Z',
          authorizedStaff: 50,
          authorizedBranches: 10,
        })
      ).toThrow(/SECURITY ERROR/i);

      // Configured strong production AUTH_SECRET signs and verifies cleanly
      const primaryAuthSecret = 'production-strong-auth-secret-32chars-minimum-ok';
      vi.stubEnv('LICENCE_SIGNING_SECRET', '');
      vi.stubEnv('AUTH_SECRET', primaryAuthSecret);

      const subRow = (await db
        .prepare(`SELECT id, expires_at FROM subscriptions WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
        .get(bizId)) as { id: string; expires_at: string };

      const issued = await issueOrUpdateLicenceForSubscription(db, {
        businessId: bizId,
        subscriptionId: subRow.id,
        planName: 'Enterprise',
        expiresAt: subRow.expires_at,
        status: 'active',
        authorizedStaff: 50,
        authorizedBranches: 10,
        features: ['all'],
      });
      const validCheck = await verifyBusinessLicenceServerSide(db, bizId, issued.licenceNumber);
      expect(validCheck.valid).toBe(true);

      // Controlled rotation: introduce LICENCE_SIGNING_SECRET while keeping AUTH_SECRET in LICENCE_SIGNING_SECRET_PREVIOUS
      vi.stubEnv('LICENCE_SIGNING_SECRET', 'new-dedicated-licence-signing-secret-v2-strong');
      vi.stubEnv('LICENCE_SIGNING_SECRET_PREVIOUS', primaryAuthSecret);
      const rotatedCheck = await verifyBusinessLicenceServerSide(db, bizId, issued.licenceNumber);
      expect(rotatedCheck.valid).toBe(true);

      // Without previous secret, old digest fails closed
      vi.stubEnv('LICENCE_SIGNING_SECRET_PREVIOUS', '');
      const mismatchCheck = await verifyBusinessLicenceServerSide(db, bizId, issued.licenceNumber);
      expect(mismatchCheck.valid).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
