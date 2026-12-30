import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-gateway-control-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'test-gateway-control-auth-secret-32-chars';
process.env.PAYMENT_ENCRYPTION_KEY = 'test-gateway-control-enc-secret-32-chars';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { bootstrapRootAdmin } from '@/lib/auth/root-bootstrap';
import { computeTotpAtStep } from '@/lib/auth/totp';
import {
  activatePlatformFlutterwaveGateway,
  configurePlatformFlutterwaveCredentials,
  deactivatePlatformFlutterwaveGateway,
  FLUTTERWAVE_ACTIVATION_CONFIRMATION_PHRASE,
  FLUTTERWAVE_DORMANT_NOTICE,
  getCentralizedGatewayControlState,
  validatePlatformFlutterwaveTestMode,
  verifyPlatformFlutterwaveReadiness,
} from '@/lib/payments/gateway-control';
import { ensureDefaultBusinessPaymentMethods } from '@/lib/payments/business-config';
import { initializePaymentWithProvider } from '@/lib/payments/providers';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as authRegisterRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as platformMfaRoute } from '@/app/api/auth/platform-mfa/route';
import { GET as checkoutOptionsGet } from '@/app/api/customer/checkout-options/route';
import { POST as customerBookingsPost } from '@/app/api/customer/bookings/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerPayInitPost } from '@/app/api/customer/payments/initiate/route';
import { POST as customerPayVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as customerVirtualAccPost } from '@/app/api/customer/payments/virtual-account/route';
import { POST as qrOrderPost } from '@/app/api/public/qr/order/route';
import { GET as managerPaySettingsGet, POST as managerPaySettingsPost } from '@/app/api/manager/payments/settings/route';
import { POST as managerSubPost } from '@/app/api/manager/subscription/route';
import { POST as superAdminPaymentsPost } from '@/app/api/super-admin/payments/route';
import { POST as rootGovernancePost } from '@/app/api/root-control/governance/route';
import { POST as businessWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';
import { POST as subscriptionWebhookPost } from '@/app/api/webhooks/subscription/[provider]/route';

function req(url: string, method: string, body?: unknown, cookie?: string, headers?: Record<string, string>) {
  const h: Record<string, string> = { 'content-type': 'application/json', ...(headers || {}) };
  if (cookie) h.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Centralized Payment Gateway Control (Paystack Active & Flutterwave Dormant)', () => {
  let rootUserId = '';
  let rootCookie = '';
  let superAdminCookie = '';
  let hotelAId = '';
  let hotelABranchId = '';
  let hotelACeoCookie = '';
  let hotelBId = '';
  let hotelBCeoCookie = '';
  let customerCookie = '';
  let qrToken = '';
  let roomId = '';
  let menuItemId = '';
  let hotelAInvoiceId = '';

  const rootEmail = 'root-gw@gnvworldwide.com';
  const rootPass = 'RootGatewayStrong#2027!';
  const gnvPaystackWebhook = 'whsec_test_gnv_platform_paystack_2027';

  beforeAll(async () => {
    vi.stubEnv('GNV_PAYSTACK_PUBLIC_KEY', 'pk_test_gnv_platform_001');
    vi.stubEnv('GNV_PAYSTACK_SECRET_KEY', 'sk_test_gnv_platform_sandbox_001_key');
    vi.stubEnv('GNV_PAYSTACK_WEBHOOK_SECRET', gnvPaystackWebhook);

    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const rootBoot = await bootstrapRootAdmin({
      email: rootEmail,
      fullName: 'GNV Root Authority',
      password: rootPass,
    });
    rootUserId = rootBoot.userId;

    const rootLoginRes = await loginRoute(
      req('http://localhost/api/auth/login', 'POST', {
        email: rootEmail,
        password: rootPass,
        portal: 'root_control',
      })
    );
    expect(rootLoginRes.status).toBe(200);
    const rootChal = await rootLoginRes.json();
    const mfaVer = await platformMfaRoute(
      req('http://localhost/api/auth/platform-mfa', 'POST', {
        action: 'verify_login',
        challengeToken: String(rootChal.challengeToken),
        totpCode: computeTotpAtStep(rootBoot.totp.base32Secret, Math.floor(Date.now() / 1000 / 30)),
      })
    );
    expect(mfaVer.status).toBe(200);
    rootCookie = mfaVer.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(rootCookie).toBeTruthy();

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      process.env.TEST_PLATFORM_ADMIN_PASSWORD || 'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Register Hotel A & Hotel B independently
    for (const cfg of [
      { name: 'Gateway Alpha Hotel', email: 'ceo-alpha@gwtest.test', slugTag: 'a' },
      { name: 'Gateway Beta Lounge', email: 'ceo-beta@gwtest.test', slugTag: 'b' },
    ]) {
      const reg = await registerBusinessRoute(
        req('http://localhost/api/businesses/register', 'POST', {
          businessName: cfg.name,
          category: 'Hotels',
          address: '10 Victoria Island',
          city: 'Lagos',
          ownerName: `CEO ${cfg.slugTag.toUpperCase()}`,
          ownerEmail: cfg.email,
          ownerPassword: 'OwnerPass2027!',
          ownerDateOfBirth: '1988-05-14',
          planCode: 'professional',
          activateTrial: true,
          requireEmailVerification: false,
        })
      );
      expect(reg.status).toBe(201);
      const regJson = await reg.json();
      const bizId = regJson.business.id;
      const brId = regJson.business.primaryBranchId;
      const loginRes = await loginRoute(
        req('http://localhost/api/auth/login', 'POST', { email: cfg.email, password: 'OwnerPass2027!' })
      );
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';
      if (cfg.slugTag === 'a') {
        hotelAId = bizId;
        hotelABranchId = brId;
        hotelACeoCookie = cookie;
      } else {
        hotelBId = bizId;
        hotelBCeoCookie = cookie;
      }
    }

    // Seed room, table QR, and food product in Hotel A
    const rcId = newId('rc');
    roomId = newId('rm');
    await db
      .prepare(`INSERT INTO room_categories (id, business_id, branch_id, name, base_price, max_occupancy) VALUES (?, ?, ?, 'Deluxe Suite', 80000, 2)`)
      .run(rcId, hotelAId, hotelABranchId);
    await db
      .prepare(`INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, floor, price_per_night, status) VALUES (?, ?, ?, ?, '101', '1', 80000, 'available')`)
      .run(roomId, hotelAId, hotelABranchId, rcId);

    const catId = newId('cat');
    menuItemId = newId('prd');
    const dept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`)
      .get(hotelAId)) as { id: string };
    await db
      .prepare(`INSERT INTO product_categories (id, business_id, department_id, name) VALUES (?, ?, ?, 'Mains')`)
      .run(catId, hotelAId, dept.id);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, category_id, department_id, name, sku, product_type, selling_price, current_qty, is_active, is_available)
         VALUES (?, ?, ?, ?, ?, 'Jollof Rice Special', 'SKU-GW-001', 'prepared_food', 12000, 50, 1, 1)`
      )
      .run(menuItemId, hotelAId, hotelABranchId, catId, dept.id);

    qrToken = 'qr_gw_test_table_1';
    await db
      .prepare(`INSERT INTO tables (id, business_id, branch_id, table_number, qr_token, status) VALUES (?, ?, ?, 'T1', ?, 'available')`)
      .run(newId('tbl'), hotelAId, hotelABranchId, qrToken);

    // Connect isolated Paystack test credentials for Hotel A and Hotel B independently
    for (const [ck, pk, sk, wh] of [
      [hotelACeoCookie, 'pk_test_alpha_123456', 'sk_test_alpha_sandbox_99999999', 'wh_alpha_secret'],
      [hotelBCeoCookie, 'pk_test_beta_654321', 'sk_test_beta_sandbox_88888888', 'wh_beta_secret'],
    ]) {
      const savePs = await managerPaySettingsPost(
        req(
          'http://localhost/api/manager/payments/settings',
          'POST',
          {
            action: 'save_gateway',
            provider: 'paystack',
            mode: 'test',
            publicKey: pk,
            secretKey: sk,
            webhookSecret: wh,
            isEnabled: true,
          },
          ck
        )
      );
      expect(savePs.status).toBe(200);
    }

    // Create customer account
    const custReg = await authRegisterRoute(
      req('http://localhost/api/auth/register', 'POST', {
        fullName: 'Adaeze Guest',
        email: 'guest-gw@example.com',
        phone: '+2348012345678',
        password: 'GuestPass2027!',
      })
    );
    expect(custReg.status).toBe(201);
    customerCookie = custReg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create an unpaid subscription invoice for Hotel A
    const invRes = await managerSubPost(
      req(
        'http://localhost/api/manager/subscription',
        'POST',
        { action: 'create_invoice', planCode: 'professional', billingAction: 'renewal' },
        hotelACeoCookie
      )
    );
    expect(invRes.status).toBe(201);
    hotelAInvoiceId = (await invRes.json()).invoice.id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
  });

  it('1. Centralized gateway state starts with Paystack ACTIVE and Flutterwave DORMANT even if env credentials exist', async () => {
    vi.stubEnv('FLUTTERWAVE_SECRET_KEY', 'FLWSECK_TEST-should-never-auto-activate');
    vi.stubEnv('GNV_FLUTTERWAVE_SECRET_KEY', 'FLWSECK_TEST-should-never-auto-activate');

    const db = await getDb();
    const state = await getCentralizedGatewayControlState(db);

    expect(state.paystack.integrated).toBe(true);
    expect(state.paystack.enabled).toBe(true);
    expect(state.paystack.status).toBe('active');
    expect(state.paystack.customerAccessible).toBe(true);
    expect(state.paystack.webhookProcessingEnabled).toBe(true);

    expect(state.flutterwave.integrated).toBe(true);
    expect(state.flutterwave.enabled).toBe(false);
    expect(state.flutterwave.status).toBe('dormant');
    expect(state.flutterwave.customerAccessible).toBe(false);
    expect(state.flutterwave.webhookProcessingEnabled).toBe(false);
    expect(state.flutterwave.notice).toBe(FLUTTERWAVE_DORMANT_NOTICE);
  });

  it('2. Hides Flutterwave from customer checkout and tenant payment settings while showing official dormant notice', async () => {
    const db = await getDb();
    // Even if a legacy business_payment_methods row had flutterwave enabled, checkout must NOT expose it while dormant
    await db
      .prepare(
        `INSERT INTO business_payment_methods (business_id, method_key, is_enabled, display_name, config_json)
         VALUES (?, 'flutterwave', 1, 'Flutterwave', '{}')
         ON CONFLICT (business_id, method_key) DO UPDATE SET is_enabled = 1`
      )
      .run(hotelAId);

    const optRes = await checkoutOptionsGet(
      new NextRequest(`http://localhost/api/customer/checkout-options?businessId=${hotelAId}`)
    );
    expect(optRes.status).toBe(200);
    const optJson = await optRes.json();
    expect(optJson.methods.find((m: { key: string }) => m.key === 'paystack')).toBeTruthy();
    expect(optJson.methods.find((m: { key: string }) => m.key === 'flutterwave')).toBeUndefined();

    const mgrRes = await managerPaySettingsGet(
      req('http://localhost/api/manager/payments/settings', 'GET', undefined, hotelACeoCookie)
    );
    expect(mgrRes.status).toBe(200);
    const mgrJson = await mgrRes.json();
    expect(mgrJson.gateways.map((g: { provider: string }) => g.provider)).toEqual(['paystack']);
    expect(mgrJson.methods.find((m: { method_key: string }) => m.method_key === 'flutterwave')).toBeUndefined();
    expect(mgrJson.dormantGateways).toEqual([
      expect.objectContaining({
        provider: 'flutterwave',
        enabled: false,
        status: 'dormant',
        message: FLUTTERWAVE_DORMANT_NOTICE,
      }),
    ]);
  });

  it('3. Blocks Flutterwave initialization, verification, virtual accounts, webhooks, and settings while dormant without creating payment records', async () => {
    const db = await getDb();
    const paymentsBefore = ((await db.prepare(`SELECT COUNT(*) AS cnt FROM payments`).get()) as { cnt: number }).cnt;

    const bookingTry = await customerBookingsPost(
      req(
        'http://localhost/api/customer/bookings',
        'POST',
        { roomId, checkInDate: '2027-02-01', checkOutDate: '2027-02-03', guestName: 'Adaeze Guest', paymentMethod: 'flutterwave' },
        customerCookie
      )
    );
    expect(bookingTry.status).toBe(400);

    const orderTry = await customerOrdersPost(
      req(
        'http://localhost/api/customer/orders',
        'POST',
        { branchId: hotelABranchId, businessId: hotelAId, orderType: 'dine_in', paymentChoice: 'online_flutterwave', items: [{ productId: menuItemId, quantity: 1 }] },
        customerCookie
      )
    );
    expect(orderTry.status).toBe(400);

    const initTry = await customerPayInitPost(
      req(
        'http://localhost/api/customer/payments/initiate',
        'POST',
        { orderId: 'ord_dummy', provider: 'flutterwave' },
        customerCookie
      )
    );
    expect(initTry.status).toBe(400);

    const verTry = await customerPayVerifyPost(
      req(
        'http://localhost/api/customer/payments/verify',
        'POST',
        { orderId: 'ord_dummy', gatewayRef: 'GW-DUMMY', provider: 'flutterwave' },
        customerCookie
      )
    );
    expect(verTry.status).toBe(400);

    const vaTry = await customerVirtualAccPost(
      req(
        'http://localhost/api/customer/payments/virtual-account',
        'POST',
        { orderId: 'ord_dummy', provider: 'flutterwave' },
        customerCookie
      )
    );
    expect(vaTry.status).toBe(400);

    const qrTry = await qrOrderPost(
      req('http://localhost/api/public/qr/order', 'POST', {
        qrToken,
        paymentMethod: 'flutterwave',
        items: [{ productId: menuItemId, quantity: 1 }],
      })
    );
    expect(qrTry.status).toBe(400);

    const subTry = await managerSubPost(
      req(
        'http://localhost/api/manager/subscription',
        'POST',
        { action: 'initiate_gateway', invoiceId: hotelAInvoiceId, provider: 'flutterwave' },
        hotelACeoCookie
      )
    );
    expect(subTry.status).toBe(400);

    const mgrSaveTry = await managerPaySettingsPost(
      req(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'save_gateway', provider: 'flutterwave', mode: 'test', publicKey: 'FLWPUBK_TEST-1', secretKey: 'FLWSECK_TEST-1' },
        hotelACeoCookie
      )
    );
    expect(mgrSaveTry.status).toBe(400);

    const saSaveTry = await superAdminPaymentsPost(
      req(
        'http://localhost/api/super-admin/payments',
        'POST',
        { action: 'update_platform_gateway', provider: 'flutterwave', mode: 'test', publicKey: 'FLWPUBK_TEST-1', secretKey: 'FLWSECK_TEST-1' },
        superAdminCookie
      )
    );
    expect(saSaveTry.status).toBe(400);

    // Direct backend provider call also rejects cleanly
    await expect(
      initializePaymentWithProvider(db, {
        businessId: hotelAId,
        provider: 'flutterwave',
        amount: 5000,
        currency: 'NGN',
        customerEmail: 'guest@example.com',
        reference: 'GW-DIRECT-FLW',
      })
    ).rejects.toMatchObject({ status: 400, code: 'GATEWAY_DORMANT' });

    // Dormant Flutterwave webhooks reject cleanly without creating payment records
    const flwBizWebhook = await businessWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/flutterwave', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'verif-hash': 'any_hash' },
        body: JSON.stringify({ event: 'charge.completed', data: { tx_ref: 'GW-FAKE', status: 'successful', amount: 12000, meta: { businessId: hotelAId } } }),
      }),
      { params: Promise.resolve({ provider: 'flutterwave' }) }
    );
    expect(flwBizWebhook.status).toBe(400);

    const flwSubWebhook = await subscriptionWebhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/flutterwave', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'verif-hash': 'any_hash' },
        body: JSON.stringify({ event: 'charge.completed', data: { tx_ref: 'GNV-SUB-FAKE', status: 'successful', amount: 450000 } }),
      }),
      { params: Promise.resolve({ provider: 'flutterwave' }) }
    );
    expect(flwSubWebhook.status).toBe(400);

    const paymentsAfter = ((await db.prepare(`SELECT COUNT(*) AS cnt FROM payments`).get()) as { cnt: number }).cnt;
    expect(paymentsAfter).toBe(paymentsBefore);

    const rejectedAudits = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'dormant_gateway_request_rejected'`)
      .get()) as { cnt: number };
    expect(Number(rejectedAudits.cnt)).toBeGreaterThan(0);
  });

  it('4. Keeps Paystack active with strict tenant isolation and separate GNV subscription settlement', async () => {
    // Tenant A Paystack order works independently from Tenant B Paystack credentials
    const ordRes = await customerOrdersPost(
      req(
        'http://localhost/api/customer/orders',
        'POST',
        {
          branchId: hotelABranchId,
          businessId: hotelAId,
          orderType: 'dine_in',
          paymentChoice: 'online_paystack',
          items: [{ productId: menuItemId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(ordRes.status).toBe(201);
    const ordJson = await ordRes.json();
    expect(ordJson.paymentGateway.provider).toBe('paystack');
    expect(ordJson.paymentGateway.instructions).not.toContain('beta');

    // GNV subscription Paystack initialization succeeds using GNV platform keys (separate from tenant A/B)
    const subInit = await managerSubPost(
      req(
        'http://localhost/api/manager/subscription',
        'POST',
        { action: 'initiate_gateway', invoiceId: hotelAInvoiceId, provider: 'paystack' },
        hotelACeoCookie
      )
    );
    expect(subInit.status).toBe(200);
    expect((await subInit.json()).payment.provider).toBe('paystack');
  });

  it('5. Blocks non-Root admins/tenants from activating Flutterwave and requires staged checks + explicit Root Admin confirmation', async () => {
    const db = await getDb();

    // Non-Root Super Admin, Tenant CEO, and Customer cannot configure or activate Flutterwave
    for (const ck of [superAdminCookie, hotelACeoCookie, customerCookie]) {
      const unauth = await rootGovernancePost(
        req(
          'http://localhost/api/root-control/governance',
          'POST',
          { action: 'activate_flutterwave_gateway', confirmActivation: true, confirmationPhrase: FLUTTERWAVE_ACTIVATION_CONFIRMATION_PHRASE },
          ck
        )
      );
      expect(unauth.status).toBe(403);
    }

    const rootCaller = { isRootAdmin: true, userId: rootUserId, fullName: 'GNV Root Authority' };

    // Step 1: Root Admin configures valid test credentials + webhook hash -> Flutterwave MUST remain DORMANT
    const cfgRes = await configurePlatformFlutterwaveCredentials(db, rootCaller, {
      mode: 'test',
      publicKey: 'FLWPUBK_TEST-root-cfg-123456',
      secretKey: 'FLWSECK_TEST-root-secret-sandbox-123456',
      webhookSecret: 'flw_wh_root_secret_hash_2027',
    });
    expect(cfgRes.gatewayControl.flutterwave.credentialsConfigured).toBe(true);
    expect(cfgRes.gatewayControl.flutterwave.credentialsVerified).toBe(true);
    expect(cfgRes.gatewayControl.flutterwave.enabled).toBe(false);
    expect(cfgRes.gatewayControl.flutterwave.status).toBe('dormant');

    // Cannot skip test validation / readiness checks
    await expect(
      activatePlatformFlutterwaveGateway(db, rootCaller, {
        confirmActivation: true,
        confirmationPhrase: FLUTTERWAVE_ACTIVATION_CONFIRMATION_PHRASE,
      })
    ).rejects.toMatchObject({ status: 400, code: 'ACTIVATION_PREREQUISITES_INCOMPLETE' });

    // Step 2: Test-mode validation passed (still dormant)
    const testVal = await validatePlatformFlutterwaveTestMode(db, rootCaller, {
      confirmTestModeValidated: true,
      testReference: 'FLW-TEST-VERIFY-001',
    });
    expect(testVal.gatewayControl.flutterwave.testModeValidated).toBe(true);
    expect(testVal.gatewayControl.flutterwave.enabled).toBe(false);

    // Step 3: Production readiness checks passed (still dormant)
    const readyRes = await verifyPlatformFlutterwaveReadiness(db, rootCaller);
    expect(readyRes.gatewayControl.flutterwave.readinessChecksPassed).toBe(true);
    expect(readyRes.gatewayControl.flutterwave.enabled).toBe(false);

    // Cannot activate without exact explicit confirmation phrase
    await expect(
      activatePlatformFlutterwaveGateway(db, rootCaller, {
        confirmActivation: true,
        confirmationPhrase: 'YES',
      })
    ).rejects.toMatchObject({ status: 400, code: 'ACTIVATION_CONFIRMATION_REQUIRED' });

    // Step 4: Explicit Root Admin confirmation activates Flutterwave & logs audit without exposing secrets
    const actRes = await rootGovernancePost(
      req(
        'http://localhost/api/root-control/governance',
        'POST',
        {
          action: 'activate_flutterwave_gateway',
          confirmActivation: true,
          confirmationPhrase: FLUTTERWAVE_ACTIVATION_CONFIRMATION_PHRASE,
        },
        rootCookie
      )
    );
    expect(actRes.status).toBe(200);
    const actJson = await actRes.json();
    expect(actJson.gatewayControl.flutterwave.enabled).toBe(true);
    expect(actJson.gatewayControl.flutterwave.status).toBe('active');
    expect(actJson.gatewayControl.flutterwave.customerAccessible).toBe(true);

    // Audit log records Root Admin activation & omits any plaintext keys
    const actAudit = (await db
      .prepare(`SELECT actor_user_id, new_value_json FROM audit_logs WHERE action = 'flutterwave_gateway_activated' ORDER BY created_at DESC LIMIT 1`)
      .get()) as { actor_user_id: string; new_value_json: string };
    expect(actAudit.actor_user_id).toBe(rootUserId);
    expect(actAudit.new_value_json).not.toContain('FLWSECK_TEST');
    expect(actAudit.new_value_json).not.toContain('flw_wh_root_secret');

    // Return Flutterwave back to Dormant cleanly
    const deactRes = await deactivatePlatformFlutterwaveGateway(db, rootCaller, 'Keep dormant for launch');
    expect(deactRes.gatewayControl.flutterwave.enabled).toBe(false);
    expect(deactRes.gatewayControl.flutterwave.status).toBe('dormant');
    expect(deactRes.gatewayControl.flutterwave.customerAccessible).toBe(false);
  });

  it('6. Checkout options safely reject nonexistent, archived, and inactive business IDs with 404 without writing payment rows, while preserving active Paystack & tenant isolation', async () => {
    const db = await getDb();

    // Missing / whitespace businessId -> 400
    const missingRes = await checkoutOptionsGet(
      new NextRequest('http://localhost/api/customer/checkout-options?businessId=%20%20')
    );
    expect(missingRes.status).toBe(400);

    // Nonexistent businessId -> 404 (not 500 FK violation) and zero rows created in business_payment_methods
    const probeBizId = 'biz_probe_nonexistent_check';
    const nonexistentRes = await checkoutOptionsGet(
      new NextRequest(`http://localhost/api/customer/checkout-options?businessId=${probeBizId}`)
    );
    expect(nonexistentRes.status).toBe(404);
    const nonexistentJson = await nonexistentRes.json();
    expect(nonexistentJson.error).toBe('Business not found');

    const probeMethodCount = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM business_payment_methods WHERE business_id = ?`)
      .get(probeBizId)) as { cnt: number };
    expect(Number(probeMethodCount.cnt)).toBe(0);

    await expect(ensureDefaultBusinessPaymentMethods(db, probeBizId)).rejects.toMatchObject({
      status: 404,
    });

    // Archived / suspended / restricted / deactivated businesses -> 404 and zero rows created
    const nonActiveStatuses = ['archived', 'suspended', 'restricted', 'deactivated'] as const;
    for (const status of nonActiveStatuses) {
      const inactiveId = newId('biz');
      await db
        .prepare(
          `INSERT INTO businesses (id, slug, name, category, currency, status)
           VALUES (?, ?, ?, 'hotel', 'NGN', ?)`
        )
        .run(inactiveId, `inactive-${status}-${inactiveId.slice(-6)}`, `Inactive ${status} Hotel`, status);

      const res = await checkoutOptionsGet(
        new NextRequest(`http://localhost/api/customer/checkout-options?businessId=${inactiveId}`)
      );
      expect(res.status).toBe(404);

      const cntRow = (await db
        .prepare(`SELECT COUNT(*) AS cnt FROM business_payment_methods WHERE business_id = ?`)
        .get(inactiveId)) as { cnt: number };
      expect(Number(cntRow.cnt)).toBe(0);
    }

    // Active businessId -> 200 with Paystack ACTIVE, Flutterwave hidden/dormant, and strict tenant scoping
    const activeRes = await checkoutOptionsGet(
      new NextRequest(`http://localhost/api/customer/checkout-options?businessId=${hotelAId}`)
    );
    expect(activeRes.status).toBe(200);
    const activeJson = await activeRes.json();
    expect(activeJson.business.id).toBe(hotelAId);
    expect(activeJson.methods.some((m: { key: string; enabled: boolean }) => m.key === 'paystack' && m.enabled)).toBe(true);
    expect(activeJson.methods.some((m: { key: string }) => m.key === 'flutterwave')).toBe(false);
    expect(JSON.stringify(activeJson)).not.toContain(hotelBId);
    expect(JSON.stringify(activeJson)).not.toContain('sk_test_');

    // Unauthorized businessId access on tenant-private payment settings endpoints
    const unauthSettings = await managerPaySettingsGet(
      req(`http://localhost/api/manager/payments/settings?businessId=${hotelAId}`, 'GET')
    );
    expect(unauthSettings.status).toBe(401);

    const customerSettings = await managerPaySettingsGet(
      req(`http://localhost/api/manager/payments/settings?businessId=${hotelAId}`, 'GET', undefined, customerCookie)
    );
    expect(customerSettings.status).toBe(403);

    // Cross-tenant CEO querying with ?businessId=<hotelAId> stays scoped to Hotel B and cannot inspect Hotel A settings
    const crossTenantSettings = await managerPaySettingsGet(
      req(`http://localhost/api/manager/payments/settings?businessId=${hotelAId}`, 'GET', undefined, hotelBCeoCookie)
    );
    expect(crossTenantSettings.status).toBe(200);
    const crossJson = await crossTenantSettings.json();
    expect(crossJson.business.id).toBe(hotelBId);
    expect(crossJson.business.id).not.toBe(hotelAId);
  });
});
