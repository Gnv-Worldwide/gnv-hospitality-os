import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-paystack-comprehensive-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'paystack-comprehensive-strong-secret-32chars';

import { closeDbForTest, getDb, newId, withTransaction } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { getPaymentGatewayAdapter, initializePaymentWithProvider, verifyPaymentWithProvider } from '@/lib/payments/providers';
import {
  applyRefundAccountingEffects,
  decideSubscriptionRefundRequest,
  getGnvFinancialIntelligence,
} from '@/lib/domain/gnv-finance';
import { processOrderPaymentOrRefund } from '@/lib/domain/orders';
import { createSubscriptionInvoice, resolvePlatformGatewayCredentials, verifyGnvSubscriptionGatewayPayment } from '@/lib/saas/subscriptions';
import { POST as businessesRegisterPost } from '@/app/api/businesses/register/route';
import { POST as customerRegisterPost } from '@/app/api/auth/register/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerInitiatePost } from '@/app/api/customer/payments/initiate/route';
import { POST as customerVerifyPost } from '@/app/api/customer/payments/verify/route';
import { PATCH as managerSettingsPatch } from '@/app/api/manager/settings/route';
import { GET as managerPaymentSettingsGet, POST as managerPaymentSettingsPost } from '@/app/api/manager/payments/settings/route';
import { POST as managerSubPost } from '@/app/api/manager/subscription/route';
import { POST as publicQrOrderPost } from '@/app/api/public/qr/order/route';
import { POST as publicQrVerifyPost } from '@/app/api/public/qr/order/verify/route';
import { POST as customerWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';
import { POST as subscriptionWebhookPost } from '@/app/api/webhooks/subscription/[provider]/route';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';

function makeReq(url: string, method: string, body?: unknown, cookie?: string, headers?: Record<string, string>) {
  const h: Record<string, string> = { ...(headers || {}) };
  if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
  if (cookie) h.cookie = cookie;
  return new NextRequest(url, {
    method,
    headers: h,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
}

function signPaystack(rawBody: string, secret: string): string {
  return crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
}

describe('Comprehensive Paystack Hardening, Webhooks, Checkout, QR & Restaurant-Only E2E', () => {
  let bizAId = '';
  let bizABranchId = '';
  let bizADeptId = '';
  let bizASlug = '';
  let ceoACookie = '';
  let bizAInvoiceId = '';

  let bizBId = '';
  let bizBBranchId = '';
  let bizBDeptId = '';

  let customerUserId = '';
  let customerCookie = '';
  let superAdminUserId = '';

  let dishAId = '';
  let qrTokenA = '';

  const bizAPaystackSecret = 'sk_live_biza_merchant_secret_1234567890';
  const bizAPaystackPublic = 'pk_live_biza_merchant_public_1234567890';
  const bizBPaystackSecret = 'sk_live_bizb_merchant_secret_0987654321';
  const gnvPlatformSecret = 'sk_live_gnv_platform_secret_555666777888';
  const gnvPlatformPublic = 'pk_live_gnv_platform_public_555666777888';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saRes = await loginPlatformAdminWithMfaInTest('superadmin@gnvworldwide.com', 'GnvSuperAdmin2027!');
    expect(saRes.status).toBe(200);
    const saRow = (await db
      .prepare(`SELECT id FROM users WHERE LOWER(email) = 'superadmin@gnvworldwide.com' LIMIT 1`)
      .get()) as { id: string };
    superAdminUserId = saRow.id;

    // Pure Restaurant A (no hotel rooms)
    const regA = await businessesRegisterPost(
      makeReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Lagos Flame Restaurant',
        category: 'Restaurants',
        address: '12 Adeola Odeku',
        city: 'Lagos',
        state: 'Lagos',
        ownerName: 'Chidi Resto CEO',
        ownerEmail: 'ceo@lagosflame.test',
        ownerPhone: '+2348011122233',
        ownerPassword: 'StrongPassword123!',
        ownerDateOfBirth: '1988-05-14',
        startMode: 'trial',
        requireEmailVerification: false,
      })
    );
    expect(regA.status).toBe(201);
    const regAJson = await regA.json();
    bizAId = regAJson.business.id;
    bizABranchId = regAJson.business.primaryBranchId;
    bizASlug = regAJson.business.slug;

    const ceoA = (await db.prepare(`SELECT id FROM users WHERE email = 'ceo@lagosflame.test'`).get()) as { id: string };
    const { signedCookie: cA } = await createUserSession({
      userId: ceoA.id,
      businessId: bizAId,
      branchId: bizABranchId,
      deviceInfo: 'vitest',
    });
    ceoACookie = `${SESSION_COOKIE_NAME}=${cA}`;

    const deptA = (await db.prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`).get(bizAId)) as { id: string };
    bizADeptId = deptA.id;

    // Seed QR table and pure-restaurant dish
    qrTokenA = `qr-flame-${crypto.randomBytes(6).toString('hex')}`;
    await db
      .prepare(`INSERT INTO tables (id, business_id, branch_id, table_number, zone, capacity, qr_token) VALUES (?, ?, ?, 'T5', 'Patio', 4, ?)`)
      .run(newId('tbl'), bizAId, bizABranchId, qrTokenA);

    dishAId = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Pepper Soup Special', 'LF-PS-01', 'prepared_food', 'bowl', 1500, 4500, 50, 50, 1)`
      )
      .run(dishAId, bizAId, bizABranchId, bizADeptId);

    // Register Restaurant B to test strict tenant isolation
    const regB = await businessesRegisterPost(
      makeReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Abuja Grill House',
        category: 'Restaurants',
        address: '8 Wuse II',
        city: 'Abuja',
        state: 'FCT',
        ownerName: 'Kemi Grill CEO',
        ownerEmail: 'ceo@abujagrill.test',
        ownerPhone: '+2348022233344',
        ownerPassword: 'StrongPassword123!',
        ownerDateOfBirth: '1988-05-14',
        startMode: 'trial',
        requireEmailVerification: false,
      })
    );
    expect(regB.status).toBe(201);
    const regBJson = await regB.json();
    bizBId = regBJson.business.id;
    bizBBranchId = regBJson.business.primaryBranchId;
    const deptB = (await db.prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`).get(bizBId)) as { id: string };
    bizBDeptId = deptB.id;

    // Configure verified live Paystack keys for Biz A & Biz B via Manager Payment Settings
    vi.stubEnv('ENABLE_GATEWAY_FETCH_IN_TESTS', 'true');
    const valSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('api.paystack.co/integration/payment_session_timeout') || url.includes('api.paystack.co/bank?')) {
        return new Response(JSON.stringify({ status: true, message: 'Valid', data: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    const saveA = await managerPaymentSettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'save_gateway',
          provider: 'paystack',
          mode: 'live',
          publicKey: bizAPaystackPublic,
          secretKey: bizAPaystackSecret,
          webhookSecret: bizAPaystackSecret,
          isEnabled: true,
        },
        ceoACookie
      )
    );
    expect(saveA.status).toBe(200);
    valSpy.mockRestore();
    vi.unstubAllEnvs();

    // Seed Biz B Paystack config directly
    const { encryptSecret } = await import('@/lib/auth/crypto');
    await db
      .prepare(
        `INSERT INTO payment_provider_configs (id, business_id, provider, public_key, secret_key_encrypted, webhook_secret_encrypted, is_enabled, mode, connection_status)
         VALUES (?, ?, 'paystack', 'pk_live_bizb_pub_000111222', ?, ?, 1, 'live', 'verified')`
      )
      .run(newId('pgw'), bizBId, encryptSecret(bizBPaystackSecret), encryptSecret(bizBPaystackSecret));

    // Create invoice for Biz A subscription tests
    const invRes = await createSubscriptionInvoice(db, {
      businessId: bizAId,
      planCodeOrId: 'essential',
      billingAction: 'upgrade',
      actorUserId: superAdminUserId,
      actorName: 'Test Admin',
    });
    bizAInvoiceId = String(invRes.id);

    // Register verified customer
    const custRes = await customerRegisterPost(
      makeReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Amaka Diner',
        email: 'amaka.diner@test.local',
        phone: '+2348099988877',
        password: 'DinerPassword123!',
      })
    );
    const custJson = await custRes.json();
    customerUserId = custJson.user.id;
    const { signedCookie: cCk } = await createUserSession({ userId: customerUserId, deviceInfo: 'vitest' });
    customerCookie = `${SESSION_COOKIE_NAME}=${cCk}`;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore cleanup error
    }
  });

  it('1. Rejects obsolete PAYSTACK_SECRET_KEY fallback & fails closed on public/secret mode mismatch', async () => {
    const db = await getDb();
    vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_legacy_only_should_be_ignored');
    vi.stubEnv('GNV_PAYSTACK_SECRET_KEY', '');
    vi.stubEnv('GNV_PAYSTACK_PUBLIC_KEY', '');

    const noLegacy = await resolvePlatformGatewayCredentials(db, 'paystack');
    expect(noLegacy.secretKey).toBe('');

    vi.stubEnv('GNV_PAYSTACK_PUBLIC_KEY', 'pk_live_valid_mode_mismatch_test_123');
    vi.stubEnv('GNV_PAYSTACK_SECRET_KEY', 'sk_test_valid_mode_mismatch_test_123');
    const mismatched = await resolvePlatformGatewayCredentials(db, 'paystack');
    expect(mismatched.hasModeMismatch).toBe(true);
    expect(mismatched.secretKey).toBe('');
    vi.unstubAllEnvs();
  });

  it('2. Fails closed on live/production Paystack initialization without configured credentials & rejects <= 0 amount', async () => {
    const db = await getDb();
    await expect(
      initializePaymentWithProvider(db, {
        businessId: 'biz_unconfigured_live',
        provider: 'paystack',
        amount: 5000,
        currency: 'NGN',
        customerEmail: 'guest@test.local',
        reference: 'GW-NO-CREDS',
        requestedMode: 'live',
      })
    ).rejects.toThrow(/Paystack|configured/i);

    await expect(
      initializePaymentWithProvider(db, {
        businessId: bizAId,
        provider: 'paystack',
        amount: 0,
        currency: 'NGN',
        customerEmail: 'guest@test.local',
        reference: 'GW-ZERO-AMT',
      })
    ).rejects.toThrow(/greater than zero/i);
  });

  it('3. Rejects 1-kobo underpayment (exact paidKobo >= expectedKobo match enforced)', async () => {
    const adapter = getPaymentGatewayAdapter('paystack');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ENABLE_GATEWAY_FETCH_IN_TESTS', 'true');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: true,
          data: {
            status: 'success',
            amount: 449999, // expected 4500.00 NGN = 450000 kobo (1 kobo short!)
            currency: 'NGN',
            reference: 'GW-SHORT-1KOBO',
            metadata: { scope: 'business_customer', businessId: bizAId },
          },
        }),
        { status: 200 }
      )
    );

    const cfgRow = {
      id: 'pgw_test',
      business_id: bizAId,
      provider: 'paystack' as const,
      public_key: bizAPaystackPublic,
      secret_key_encrypted: (await import('@/lib/auth/crypto')).encryptSecret(bizAPaystackSecret),
      encryption_key_encrypted: '',
      webhook_secret_encrypted: '',
      is_enabled: 1,
      mode: 'live' as const,
      connection_status: 'verified',
      merchant_name: 'Lagos Flame',
      merchant_email: 'ceo@lagosflame.test',
      merchant_id: 'LF-01',
      supports_virtual_accounts: 0,
    };

    const res = await adapter.verifyTransaction(cfgRow, {
      reference: 'GW-SHORT-1KOBO',
      expectedAmount: 4500,
      expectedCurrency: 'NGN',
      expectedMetadata: { scope: 'business_customer', businessId: bizAId },
    });
    expect(res.verified).toBe(false);
    fetchSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('4. Customer webhook validates HMAC before cross-tenant link lookup, rejects meta.amountInMajor inflation & missing currency', async () => {
    const db = await getDb();
    const order = await withTransaction((tx) =>
      createAndRouteOrder(tx, {
        businessId: bizAId,
        branchId: bizABranchId,
        customerId: null,
        customerName: 'Amaka Diner',
        orderType: 'dine_in',
        paymentChoice: 'online_paystack',
        gatewayRef: 'GW-WH-HARDEN-1',
        gatewayProvider: 'paystack',
        items: [{ productId: dishAId, quantity: 2 }], // 9000 NGN total (+ tax/service)
        createdByUserId: customerUserId,
        createdByName: 'Amaka Diner',
        isCustomerSelfOrder: true,
      })
    );

    // Cross-tenant Biz B order ID injected with Biz A metadata + INVALID signature -> must return 401 (no pre-auth cross-tenant 403 oracle!)
    const orderB = await withTransaction((tx) =>
      createAndRouteOrder(tx, {
        businessId: bizBId,
        branchId: bizBBranchId,
        customerId: null,
        customerName: 'Biz B Diner',
        orderType: 'dine_in',
        paymentChoice: 'online_paystack',
        gatewayRef: 'GW-BIZB-1',
        gatewayProvider: 'paystack',
        items: [],
      }).catch(() => ({ orderId: 'ord_fake_b', folioId: 'fol_fake_b' }))
    );

    const forgedCrossBody = JSON.stringify({
      event: 'charge.success',
      data: {
        reference: 'GW-WH-HARDEN-1',
        status: 'success',
        amount: 900000,
        currency: 'NGN',
        metadata: { businessId: bizAId, orderId: orderB.orderId, scope: 'business_customer' },
      },
    });
    const forgedSigRes = await customerWebhookPost(
      makeReq('http://localhost/api/webhooks/payments/paystack', 'POST', forgedCrossBody, undefined, {
        'x-paystack-signature': '00'.repeat(64),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(forgedSigRes.status).toBe(401);

    // Missing currency on successful charge webhook in production -> rejected 400
    vi.stubEnv('NODE_ENV', 'production');
    const missingCurrBody = JSON.stringify({
      event: 'charge.success',
      data: {
        reference: 'GW-WH-HARDEN-1',
        status: 'success',
        amount: 900000,
        metadata: { businessId: bizAId, orderId: order.orderId, scope: 'business_customer' },
      },
    });
    const missingCurrRes = await customerWebhookPost(
      makeReq('http://localhost/api/webhooks/payments/paystack', 'POST', missingCurrBody, undefined, {
        'x-paystack-signature': signPaystack(missingCurrBody, bizAPaystackSecret),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(missingCurrRes.status).toBe(400);
    vi.unstubAllEnvs();

    // Attempt meta.amountInMajor: true inflation attack (90 kobo with meta.amountInMajor: true = 0.90 NGN, NOT 90 NGN)
    const inflationBody = JSON.stringify({
      event: 'charge.success',
      data: {
        reference: 'GW-WH-INFL-1',
        status: 'success',
        amount: 90,
        currency: 'NGN',
        metadata: { businessId: bizAId, orderId: order.orderId, folioId: order.folioId, amountInMajor: true },
      },
    });
    const inflRes = await customerWebhookPost(
      makeReq('http://localhost/api/webhooks/payments/paystack', 'POST', inflationBody, undefined, {
        'x-paystack-signature': signPaystack(inflationBody, bizAPaystackSecret),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(inflRes.status).toBe(200);
    const ordAfterInfl = (await db.prepare(`SELECT amount_paid, payment_status FROM orders WHERE id = ?`).get(order.orderId)) as {
      amount_paid: number;
      payment_status: string;
    };
    // Only 0.90 NGN (90 kobo) was credited, NEVER 90 NGN!
    expect(ordAfterInfl.amount_paid).toBeCloseTo(0.9, 2);
    expect(ordAfterInfl.payment_status).toBe('partial');

    // Multiple partial refunds on different provider refund IDs must both record without collision
    const ref1Body = JSON.stringify({
      event: 'refund.processed',
      data: { id: 'RFD-101', reference: 'GW-WH-INFL-1', amount: 40, currency: 'NGN', metadata: { businessId: bizAId, orderId: order.orderId, folioId: order.folioId } },
    });
    const r1 = await customerWebhookPost(
      makeReq('http://localhost/api/webhooks/payments/paystack', 'POST', ref1Body, undefined, {
        'x-paystack-signature': signPaystack(ref1Body, bizAPaystackSecret),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect((await r1.json()).status).toBe('refunded');

    const ref2Body = JSON.stringify({
      event: 'refund.processed',
      data: { id: 'RFD-102', reference: 'GW-WH-INFL-1', amount: 50, currency: 'NGN', metadata: { businessId: bizAId, orderId: order.orderId, folioId: order.folioId } },
    });
    const r2 = await customerWebhookPost(
      makeReq('http://localhost/api/webhooks/payments/paystack', 'POST', ref2Body, undefined, {
        'x-paystack-signature': signPaystack(ref2Body, bizAPaystackSecret),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    const r2Json = await r2.json();
    expect(r2Json.status).toBe('refunded');
    expect(r2Json.deduplicated).not.toBe(true);
  });

  it('5. Customer Pay Balance / Pay Online initiate endpoint issues real gatewayRef & QR Paystack guest verify works end-to-end without rooms', async () => {
    const db = await getDb();
    // Place restaurant dine-in order paying later first
    const ordRes = await customerOrdersPost(
      makeReq(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          orderType: 'dine_in',
          tableOrRoomLabel: 'Table T5',
          paymentChoice: 'pay_at_business',
          items: [{ productId: dishAId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(ordRes.status).toBe(201);
    const ordJson = await ordRes.json();

    // Now customer initiates Paystack checkout for that existing unpaid order via POST /api/customer/payments/initiate
    vi.stubEnv('ENABLE_GATEWAY_FETCH_IN_TESTS', 'true');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/transaction/initialize')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({
            status: true,
            data: {
              authorization_url: `https://checkout.paystack.com/${parsed.reference}`,
              reference: parsed.reference,
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/transaction/verify/')) {
        const ref = url.split('/').pop()!;
        return new Response(
          JSON.stringify({
            status: true,
            data: {
              status: 'success',
              amount: Math.round(ordJson.totalAmount * 100),
              currency: 'NGN',
              reference: ref,
              metadata: { scope: 'business_customer', businessId: bizAId, orderId: ordJson.orderId },
            },
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const initRes = await customerInitiatePost(
      makeReq('http://localhost/api/customer/payments/initiate', 'POST', { orderId: ordJson.orderId }, customerCookie)
    );
    expect(initRes.status).toBe(200);
    const initJson = await initRes.json();
    expect(initJson.gatewaySession.authorizationUrl).toContain('checkout.paystack.com');
    expect(initJson.gatewaySession.requiresExternalRedirect).toBe(true);

    const verRes = await customerVerifyPost(
      makeReq(
        'http://localhost/api/customer/payments/verify',
        'POST',
        { orderId: ordJson.orderId, provider: 'paystack', gatewayRef: initJson.gatewaySession.gatewayRef },
        customerCookie
      )
    );
    expect(verRes.status).toBe(200);
    expect((await verRes.json()).verified).toBe(true);

    // Public unauthenticated QR guest order + Paystack verify (pure Restaurants venue!)
    const qrOrdRes = await publicQrOrderPost(
      makeReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: qrTokenA,
        guestName: 'Walk-in QR Guest',
        paymentMethod: 'paystack',
        payNow: true,
        items: [{ productId: dishAId, quantity: 2 }],
      })
    );
    expect(qrOrdRes.status).toBe(201);
    const qrOrd = await qrOrdRes.json();
    expect(qrOrd.requiresPaymentVerification).toBe(true);

    fetchSpy.mockImplementationOnce(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/transaction/verify/')) {
        return new Response(
          JSON.stringify({
            status: true,
            data: {
              status: 'success',
              amount: Math.round(qrOrd.totalAmount * 100),
              currency: 'NGN',
              reference: qrOrd.paymentGateway.reference,
              metadata: { scope: 'business_customer', businessId: bizAId, orderId: qrOrd.orderId },
            },
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const qrVerRes = await publicQrVerifyPost(
      makeReq('http://localhost/api/public/qr/order/verify', 'POST', {
        qrToken: qrTokenA,
        orderId: qrOrd.orderId,
        gatewayRef: qrOrd.paymentGateway.reference,
      })
    );
    expect(qrVerRes.status).toBe(200);
    const qrVerJson = await qrVerRes.json();
    expect(qrVerJson.verified).toBe(true);
    expect(qrVerJson.receiptNumber).toBeTruthy();

    fetchSpy.mockRestore();
    vi.unstubAllEnvs();

    // Disable paystack on Biz A & ensure QR Paystack order is cleanly blocked
    await managerPaymentSettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'update_payment_method', methodKey: 'paystack', isEnabled: false },
        ceoACookie
      )
    );
    const qrBlocked = await publicQrOrderPost(
      makeReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: qrTokenA,
        paymentMethod: 'paystack',
        items: [{ productId: dishAId, quantity: 1 }],
      })
    );
    expect(qrBlocked.status).toBe(400);
  });

  it('6. Persists payment notification preferences, validates /api/manager/settings gateway writes, blocks fake online order refunds, & enforces subscription webhook signature ordering + accurate refund revenue math', async () => {
    const db = await getDb();

    // Notification prefs persist cleanly
    const prefRes = await managerPaymentSettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'update_notification_preferences',
          instantPaidAlert: true,
          bankTransferSubmittedAlert: false,
          failedWebhookAlert: true,
        },
        ceoACookie
      )
    );
    expect(prefRes.status).toBe(200);
    const reloaded = await (await managerPaymentSettingsGet(makeReq('http://localhost/api/manager/payments/settings', 'GET', undefined, ceoACookie))).json();
    expect(reloaded.notificationPrefs.bankTransferSubmittedAlert).toBe(false);
    expect(reloaded.notificationPrefs.failedWebhookAlert).toBe(true);

    // /api/manager/settings rejects unvalidated/bogus Paystack credentials via saveGatewayConfiguration
    const badSettings = await managerSettingsPatch(
      makeReq(
        'http://localhost/api/manager/settings',
        'PATCH',
        {
          paymentProvider: {
            provider: 'paystack',
            mode: 'live',
            publicKey: 'invalid_pub',
            secretKey: 'invalid_sec',
          },
        },
        ceoACookie
      )
    );
    expect(badSettings.status).toBe(400);

    // Block fake paystack refund in processOrderPaymentOrRefund
    await expect(
      withTransaction((tx) =>
        processOrderPaymentOrRefund(tx, {
          businessId: bizAId,
          orderId: 'ord_any',
          departmentId: bizADeptId,
          paymentMethod: 'paystack',
          paymentType: 'refund',
          amount: 1000,
          actorUserId: superAdminUserId,
          actorName: 'Cashier',
        })
      )
    ).rejects.toThrow(/Folio Refund/i);

    // Payment Ownership mismatch rejects business_customer on subscription endpoint (400),
    // while invalid signature on platform scope rejects with 401
    vi.stubEnv('GNV_PAYSTACK_PUBLIC_KEY', gnvPlatformPublic);
    vi.stubEnv('GNV_PAYSTACK_SECRET_KEY', gnvPlatformSecret);
    vi.stubEnv('GNV_PAYSTACK_WEBHOOK_SECRET', gnvPlatformSecret);

    const custScopeBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: 'SUB-1', metadata: { scope: 'business_customer' } },
    });
    const ownershipRes = await subscriptionWebhookPost(
      makeReq('http://localhost/api/webhooks/subscription/paystack', 'POST', custScopeBody, undefined, {
        'x-paystack-signature': 'bad_sig',
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(ownershipRes.status).toBe(400);

    const badPlatBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: 'SUB-1', metadata: { scope: 'gnv_subscription' } },
    });
    const unauthScope = await subscriptionWebhookPost(
      makeReq('http://localhost/api/webhooks/subscription/paystack', 'POST', badPlatBody, undefined, {
        'x-paystack-signature': 'bad_sig',
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(unauthScope.status).toBe(401);

    // Simulate paid subscription + full refund & verify netCollectedRevenue does NOT double-subtract!
    const spayId = newId('spay');
    const spayRef = 'GNV-SUB-REV-MATH';
    await db
      .prepare(
        `INSERT INTO subscription_payments (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status, payer_email, verified_at, created_at)
         VALUES (?, ?, ?, ?, (SELECT id FROM subscriptions WHERE business_id = ? LIMIT 1), 'paystack', 150000, 'NGN', 'paid', 'ceo@lagosflame.test', datetime('now'), datetime('now'))`
      )
      .run(spayId, spayRef, bizAInvoiceId, bizAId, bizAId);

    // Prevent charge.failed from regressing 'paid' payment
    const lateFailBody = JSON.stringify({ event: 'charge.failed', data: { reference: spayRef, status: 'failed' } });
    await subscriptionWebhookPost(
      makeReq('http://localhost/api/webhooks/subscription/paystack', 'POST', lateFailBody, undefined, {
        'x-paystack-signature': signPaystack(lateFailBody, gnvPlatformSecret),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    const spAfterFail = (await db.prepare(`SELECT status FROM subscription_payments WHERE id = ?`).get(spayId)) as { status: string };
    expect(spAfterFail.status).toBe('paid');

    // Create + concurrently decide a refund request -> second caller must get 409 ALREADY_PROCESSED
    const reqId = newId('rreq');
    await db
      .prepare(
        `INSERT INTO subscription_refund_requests (id, refund_ref, business_id, subscription_id, invoice_id, payment_id, requested_by_user_id, requested_by_name, refund_amount, currency, provider, status, reason, created_at)
         VALUES (?, 'RFD-CONC-1', ?, (SELECT id FROM subscriptions WHERE business_id = ? LIMIT 1), ?, ?, (SELECT id FROM users WHERE LOWER(email) = 'supportadmin@gnvworldwide.com' LIMIT 1), 'Requester', 150000, 'NGN', 'paystack', 'pending_review', 'Customer requested annual cancel refund', datetime('now'))`
      )
      .run(reqId, bizAId, bizAId, bizAInvoiceId, spayId);

    const [d1, d2] = await Promise.allSettled([
      decideSubscriptionRefundRequest(db, {
        requestId: reqId,
        decision: 'approve',
        executionMode: 'manual_adjustment',
        actorUserId: superAdminUserId,
        actorName: 'Approver',
      }),
      decideSubscriptionRefundRequest(db, {
        requestId: reqId,
        decision: 'approve',
        executionMode: 'manual_adjustment',
        actorUserId: superAdminUserId,
        actorName: 'Approver',
      }),
    ]);
    const fulfilledCount = [d1, d2].filter((r) => r.status === 'fulfilled').length;
    expect(fulfilledCount).toBe(1);

    // Check finance summary: gross = 150k, refundsTotal = 150k, net = 0 (not corrupted by double subtraction!)
    const fin = await getGnvFinancialIntelligence(db, { currency: 'NGN' });
    const ngnSummary = fin.currencies.find((c) => c.currency === 'NGN');
    expect(ngnSummary?.totalRevenueCollected).toBe(150000);
    expect(ngnSummary?.refundsTotal).toBe(150000);
    expect(ngnSummary?.netCollectedRevenue).toBe(0);

    // Duplicate applyRefundAccountingEffects with providerRefundRef must be deduplicated cleanly
    await applyRefundAccountingEffects(db, {
      refundId: reqId,
      refundRef: 'RFD-OTHER-REF',
      providerRefundRef: 'MANUAL-RFD-CONC-1',
      executionLabel: 'Manual Accounting Adjustment',
      payment: { id: spayId, business_id: bizAId, subscription_id: null, invoice_id: bizAInvoiceId, amount: 150000, currency: 'NGN', provider: 'paystack', payment_ref: spayRef },
      refundAmount: 150000,
      reason: 'Duplicate guard test',
      revokeLicence: false,
      actorUserId: superAdminUserId,
      actorName: 'Approver',
      now: new Date().toISOString(),
    });
    const refundRows = (await db.prepare(`SELECT COUNT(*) AS cnt FROM platform_subscription_ledger WHERE payment_id = ? AND entry_type = 'refund'`).get(spayId)) as { cnt: number };
    expect(Number(refundRows.cnt)).toBe(1);
    vi.unstubAllEnvs();
  });
});
