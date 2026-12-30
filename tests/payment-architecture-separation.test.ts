import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-pay-sep-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import { closeDbForTest, getDb } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as authRegisterRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { GET as superAdminOverviewGet } from '@/app/api/super-admin/overview/route';
import {
  GET as paymentSettingsGet,
  POST as paymentSettingsPost,
} from '@/app/api/manager/payments/settings/route';
import { GET as managerOverviewGet } from '@/app/api/manager/overview/route';
import { GET as accountantDashGet } from '@/app/api/accountant/dashboard/route';
import { POST as accountantRefundPost } from '@/app/api/accountant/folios/[id]/refund/route';
import { POST as customerBookingsPost } from '@/app/api/customer/bookings/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as managerSubPost } from '@/app/api/manager/subscription/route';
import { POST as businessWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';

function makeJsonReq(
  url: string,
  method: string,
  body?: unknown,
  cookie?: string,
  extraHeaders?: Record<string, string>
) {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('HOSPITALITY OS — Direct Business Settlement & GNV Subscription Separation (9 Scenarios)', () => {
  let superAdminCookie = '';

  // Tenant 1: Hotel (uses Paystack)
  let hotelId = '';
  let hotelBranchId = '';
  let hotelRoomId = '';
  let hotelCeoCookie = '';
  let hotelBankId = '';
  const hotelPaystackSecret = 'sk_test_hotel_merchant_001122334455667788';
  const hotelPaystackWebhook = 'whsec_hotel_direct_001122334455';

  // Tenant 2: Restaurant (uses its own independent Paystack account)
  let restId = '';
  let restBranchId = '';
  let restDishId = '';
  let restCeoCookie = '';
  let restBankId = '';
  const restPaystackSecret = 'sk_test_rest_merchant_9988776655443322';
  const restPaystackWebhook = 'whsec_rest_direct_998877';

  // GNV Platform keys (MUST NEVER touch tenant customer payments)
  const gnvPaystackSecret = 'sk_test_gnv_platform_sub_7766554433221100';

  let customerCookie = '';
  let hotelBookingFolioId = '';
  let hotelBookingGatewayRef = '';
  let hotelBookingTotal = 0;

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // 1. Register Hotel
    const rH = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Zaria Royal Suites',
        category: 'Hotels',
        businessEmail: 'info@zariaroyal.test',
        phone: '+2348061112233',
        address: '10 Sokoto Road',
        city: 'Abuja',
        state: 'FCT',
        country: 'Nigeria',
        ownerName: 'Ibrahim Musa',
        ownerEmail: 'ceo@zariaroyal.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jH = await rH.json();
    hotelId = jH.business.id;
    hotelBranchId = jH.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@zariaroyal.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${hotelId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Payment separation test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: hotelId }) }
    );
    hotelCeoCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@zariaroyal.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    await paymentSettingsPost(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'save_gateway',
          provider: 'paystack',
          mode: 'test',
          publicKey: 'pk_test_hotel_merchant_001122334455667788',
          secretKey: hotelPaystackSecret,
          webhookSecret: hotelPaystackWebhook,
          isEnabled: true,
        },
        hotelCeoCookie
      )
    );
    await paymentSettingsPost(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'update_payment_method', methodKey: 'paystack', isEnabled: true },
        hotelCeoCookie
      )
    );
    const hBankRes = await paymentSettingsPost(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'add_bank_account',
          bankName: 'Zenith Bank',
          accountName: 'Zaria Royal Suites Ltd',
          accountNumber: '1011223344',
          purpose: 'accommodation',
          isDefault: true,
        },
        hotelCeoCookie
      )
    );
    hotelBankId = (await hBankRes.json()).id;

    await db
      .prepare(
        `INSERT INTO room_categories (id, business_id, branch_id, name, base_price, max_occupancy)
         VALUES ('rc_sep_h', ?, ?, 'Ambassador Suite', 40000, 2)`
      )
      .run(hotelId, hotelBranchId);
    hotelRoomId = 'rm_sep_101';
    await db
      .prepare(
        `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status, is_active)
         VALUES (?, ?, ?, 'rc_sep_h', '501', 40000, 'available', 1)`
      )
      .run(hotelRoomId, hotelId, hotelBranchId);

    // 2. Register Restaurant
    const rR = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Mama Cass Bistro',
        category: 'Restaurants',
        businessEmail: 'info@mamacass.test',
        phone: '+2348069998877',
        address: '45 Opebi Road',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Yinka Ade',
        ownerEmail: 'ceo@mamacass.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jR = await rR.json();
    restId = jR.business.id;
    restBranchId = jR.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@mamacass.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${restId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Payment separation test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: restId }) }
    );
    restCeoCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@mamacass.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    await paymentSettingsPost(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'save_gateway',
          provider: 'paystack',
          mode: 'test',
          publicKey: 'pk_test_rest_merchant_9988776655443322',
          secretKey: restPaystackSecret,
          webhookSecret: restPaystackWebhook,
          isEnabled: true,
        },
        restCeoCookie
      )
    );
    await paymentSettingsPost(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'update_payment_method', methodKey: 'paystack', isEnabled: true },
        restCeoCookie
      )
    );
    const rBankRes = await paymentSettingsPost(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'add_bank_account',
          bankName: 'GTBank',
          accountName: 'Mama Cass Bistro Ltd',
          accountNumber: '0223344556',
          purpose: 'restaurant',
          isDefault: true,
        },
        restCeoCookie
      )
    );
    restBankId = (await rBankRes.json()).id;

    const kDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND type = 'kitchen' LIMIT 1`)
      .get(restId)) as { id: string };
    restDishId = 'prod_sep_ofada';
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, purchase_price, selling_price, current_qty, is_available, is_active)
         VALUES (?, ?, ?, ?, 'Ofada Rice & Sauce', 'MC-OFD-01', 'prepared_food', 2500, 6000, 40, 1, 1)`
      )
      .run(restDishId, restId, restBranchId, kDept.id);

    // 3. Register Customer
    const cReg = await authRegisterRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Amina Guest',
        email: 'amina.sep@example.com',
        phone: '+2348071112233',
        password: 'Password123!',
      })
    );
    customerCookie = cReg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  afterAll(async () => {
    delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    delete process.env.GNV_PAYSTACK_PUBLIC_KEY;
    delete process.env.GNV_PAYSTACK_SECRET_KEY;
    await closeDbForTest();
    try {
      fs.rmSync(TEST_DB_PATH, { force: true });
    } catch {
      // ignore
    }
  });

  it('1. Hotel customer booking payment uses ONLY the hotel’s Paystack merchant credentials and bank account', async () => {
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    process.env.GNV_PAYSTACK_PUBLIC_KEY = 'pk_test_gnv_platform_sub_7766554433221100';
    process.env.GNV_PAYSTACK_SECRET_KEY = gnvPaystackSecret;

    const authHeadersSeen: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const authHeader = String((init?.headers as Record<string, string>)?.Authorization || '');
      authHeadersSeen.push(authHeader);

      if (url.startsWith('https://api.paystack.co/transaction/initialize')) {
        return new Response(
          JSON.stringify({
            status: true,
            data: { authorization_url: 'https://checkout.paystack.com/hotel-zaria-01', reference: 'PSK-ZARIA-1' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('https://api.paystack.co/transaction/verify/')) {
        return new Response(
          JSON.stringify({
            status: true,
            data: { status: 'success', amount: Math.round(hotelBookingTotal * 100), currency: 'NGN', reference: url.split('/').pop() },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    try {
      const bookRes = await customerBookingsPost(
        makeJsonReq(
          'http://localhost/api/customer/bookings',
          'POST',
          {
            businessId: hotelId,
            branchId: hotelBranchId,
            roomId: hotelRoomId,
            checkInDate: '2027-07-10',
            checkOutDate: '2027-07-11',
            paymentMethod: 'paystack',
            guestName: 'Amina Guest',
            guestPhone: '+2348071112233',
          },
          customerCookie
        )
      );
      expect(bookRes.status).toBe(201);
      const bookJson = await bookRes.json();
      hotelBookingFolioId = bookJson.folioId;
      hotelBookingGatewayRef = bookJson.paymentGateway.reference;
      hotelBookingTotal = bookJson.totalAmount;

      // Verify hotel's Paystack secret was used, NEVER GNV's!
      expect(authHeadersSeen[0]).toBe(`Bearer ${hotelPaystackSecret}`);
      expect(authHeadersSeen.join(',')).not.toContain(gnvPaystackSecret);

      const verRes = await customerVerifyPost(
        makeJsonReq(
          'http://localhost/api/customer/payments/verify',
          'POST',
          { reservationId: bookJson.reservationId, provider: 'paystack', gatewayRef: hotelBookingGatewayRef },
          customerCookie
        )
      );
      expect(verRes.status).toBe(200);
      expect(authHeadersSeen[1]).toBe(`Bearer ${hotelPaystackSecret}`);

      const db = await getDb();
      const payRow = (await db
        .prepare(`SELECT bank_account_id, platform_fee_amount, net_business_amount, amount FROM payments WHERE business_id = ? AND folio_id = ?`)
        .get(hotelId, hotelBookingFolioId)) as {
        bank_account_id: string;
        platform_fee_amount: number;
        net_business_amount: number;
        amount: number;
      };
      expect(payRow.bank_account_id).toBe(hotelBankId);
      expect(payRow.platform_fee_amount).toBe(0);
      expect(payRow.net_business_amount).toBe(payRow.amount);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('2. Restaurant customer payment uses ONLY the restaurant’s Paystack credentials and bank account', async () => {
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    const authHeadersSeen: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      authHeadersSeen.push(String((init?.headers as Record<string, string>)?.Authorization || ''));
      if (url.startsWith('https://api.paystack.co/transaction/initialize')) {
        return new Response(
          JSON.stringify({
            status: true,
            data: { authorization_url: 'https://checkout.paystack.com/rest-01', access_code: 'ac_rest_01', reference: 'REF-REST-01' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('https://api.paystack.co/transaction/verify/')) {
        return new Response(
          JSON.stringify({ status: true, data: { status: 'success', amount: 675000, currency: 'NGN', reference: url.split('/').pop() } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    try {
      const ordRes = await customerOrdersPost(
        makeJsonReq(
          'http://localhost/api/customer/orders',
          'POST',
          {
            businessId: restId,
            branchId: restBranchId,
            orderType: 'takeaway',
            paymentChoice: 'online_paystack',
            items: [{ productId: restDishId, quantity: 1 }],
          },
          customerCookie
        )
      );
      expect(ordRes.status).toBe(201);
      const ord = await ordRes.json();
      expect(authHeadersSeen[0]).toBe(`Bearer ${restPaystackSecret}`);

      const ver = await customerVerifyPost(
        makeJsonReq(
          'http://localhost/api/customer/payments/verify',
          'POST',
          { orderId: ord.orderId, provider: 'paystack', gatewayRef: ord.paymentGateway.reference },
          customerCookie
        )
      );
      expect(ver.status).toBe(200);
      expect(authHeadersSeen[1]).toBe(`Bearer ${restPaystackSecret}`);

      const db = await getDb();
      const payRow = (await db
        .prepare(`SELECT bank_account_id, platform_fee_amount, net_business_amount, amount FROM payments WHERE business_id = ? AND order_id = ?`)
        .get(restId, ord.orderId)) as {
        bank_account_id: string;
        platform_fee_amount: number;
        net_business_amount: number;
        amount: number;
      };
      expect(payRow.bank_account_id).toBe(restBankId);
      expect(payRow.platform_fee_amount).toBe(0);
      expect(payRow.net_business_amount).toBe(payRow.amount);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('3. Customer sales never enter GNV’s subscription account or revenue ledger', async () => {
    const db = await getDb();
    const subLedgerRows = (await db.prepare(`SELECT COUNT(*) AS cnt FROM platform_subscription_ledger`).get()) as { cnt: number };
    const subPayRows = (await db.prepare(`SELECT COUNT(*) AS cnt FROM subscription_payments WHERE status = 'paid'`).get()) as { cnt: number };
    expect(subLedgerRows.cnt).toBe(0);
    expect(subPayRows.cnt).toBe(0);

    const saOverview = await (
      await superAdminOverviewGet(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, superAdminCookie))
    ).json();
    expect(saOverview.kpis.grossRevenue).toBe(0);
    expect(saOverview.kpis.netRevenue).toBe(0);
    // Super Admin sees aggregate business volume ONLY clearly marked business-owned with 0 GNV revenue
    expect(saOverview.businessOwnedVolume.ownership).toBe('BUSINESS_OWNED_DIRECT_SETTLEMENT');
    expect(saOverview.businessOwnedVolume.gnvRevenueShare).toBe(0);
    expect(saOverview.businessOwnedVolume.totalBusinessCustomerSales).toBeGreaterThan(0);
  });

  it('4. GNV subscription payments settle strictly to GNV WORLDWIDE LIMITED using GNV credentials', async () => {
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    process.env.GNV_PAYSTACK_PUBLIC_KEY = 'pk_test_gnv_platform_sub_7766554433221100';
    process.env.GNV_PAYSTACK_SECRET_KEY = gnvPaystackSecret;

    const authHeadersSeen: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      authHeadersSeen.push(String((init?.headers as Record<string, string>)?.Authorization || ''));
      if (url.startsWith('https://api.paystack.co/transaction/initialize')) {
        return new Response(
          JSON.stringify({ status: true, data: { authorization_url: 'https://checkout.paystack.com/gnv-sub-01', reference: 'GNV-SUB-TEST' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('https://api.paystack.co/transaction/verify/')) {
        return new Response(
          JSON.stringify({ status: true, data: { status: 'success', amount: 45000000, currency: 'NGN', reference: url.split('/').pop() } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    try {
      const invRes = await managerSubPost(
        makeJsonReq(
          'http://localhost/api/manager/subscription',
          'POST',
          { action: 'create_invoice', planCode: 'professional', billingAction: 'renewal' },
          hotelCeoCookie
        )
      );
      const invId = (await invRes.json()).invoice.id;

      const initSub = await managerSubPost(
        makeJsonReq(
          'http://localhost/api/manager/subscription',
          'POST',
          { action: 'initiate_gateway', invoiceId: invId, provider: 'paystack' },
          hotelCeoCookie
        )
      );
      expect(initSub.status).toBe(200);
      const subPay = (await initSub.json()).payment;
      expect(subPay.settlementAccount.accountNumber).toBe('1032106454');
      expect(subPay.settlementAccount.accountName).toBe('GNV WORLDWIDE LIMITED');
      expect(authHeadersSeen[0]).toBe(`Bearer ${gnvPaystackSecret}`);
      expect(authHeadersSeen.join(',')).not.toContain(hotelPaystackSecret);

      const verSub = await managerSubPost(
        makeJsonReq(
          'http://localhost/api/manager/subscription',
          'POST',
          { action: 'verify_gateway', paymentRef: subPay.paymentRef },
          hotelCeoCookie
        )
      );
      expect(verSub.status).toBe(200);
      expect((await verSub.json()).verified).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('5. A business cannot access another business’s payment credentials or expose secrets in browser responses', async () => {
    const hotelSet = await (
      await paymentSettingsGet(makeJsonReq('http://localhost/api/manager/payments/settings', 'GET', undefined, hotelCeoCookie))
    ).json();
    const restSet = await (
      await paymentSettingsGet(makeJsonReq('http://localhost/api/manager/payments/settings', 'GET', undefined, restCeoCookie))
    ).json();

    expect(hotelSet.business.id).toBe(hotelId);
    expect(restSet.business.id).toBe(restId);
    expect(JSON.stringify(hotelSet)).not.toContain(hotelPaystackSecret);
    expect(JSON.stringify(hotelSet)).not.toContain(restPaystackSecret);
    expect(JSON.stringify(restSet)).not.toContain(hotelBankId);
    expect(JSON.stringify(restSet)).not.toContain(restPaystackSecret);
  });

  it('6. Webhooks cannot credit another business (cross-tenant metadata & mismatched webhook secrets rejected)', async () => {
    const ordRes = await customerOrdersPost(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: restId,
          branchId: restBranchId,
          orderType: 'takeaway',
          paymentChoice: 'online_paystack',
          items: [{ productId: restDishId, quantity: 1 }],
        },
        customerCookie
      )
    );
    const restOrd = await ordRes.json();

    // Hotel's webhook secret cannot verify Restaurant's payment
    const badWhBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: restOrd.paymentGateway.reference, amount: 675000, status: 'success', metadata: { scope: 'business_customer', businessId: restId, orderId: restOrd.orderId } },
    });
    const wrongHotelSig = crypto.createHmac('sha512', hotelPaystackWebhook).update(badWhBody).digest('hex');
    const wrongSecretTry = await businessWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': wrongHotelSig },
        body: badWhBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(wrongSecretTry.status).toBe(401);

    // Explicit Flutterwave webhook rejects with 400
    const flwWebhookTry = await businessWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/flutterwave', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: badWhBody,
      }),
      { params: Promise.resolve({ provider: 'flutterwave' }) }
    );
    expect(flwWebhookTry.status).toBe(400);

    // Signing with Hotel's secret while targeting Hotel businessId + Restaurant's orderId rejected 403
    const spoofOrderBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: restOrd.paymentGateway.reference, amount: 675000, status: 'success', metadata: { scope: 'business_customer', businessId: hotelId, orderId: restOrd.orderId } },
    });
    const hotelSig = crypto.createHmac('sha512', hotelPaystackWebhook).update(spoofOrderBody).digest('hex');
    const spoofTry = await businessWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': hotelSig },
        body: spoofOrderBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(spoofTry.status).toBe(403);
  });

  it('7. Failed and pending payments do not create false successful receipts', async () => {
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    let fakeStatus = 'pending';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://api.paystack.co/transaction/initialize')) {
        return new Response(
          JSON.stringify({
            status: true,
            data: { authorization_url: 'https://checkout.paystack.com/pending-test', access_code: 'ac_pend', reference: 'GW-PEND' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ status: true, data: { status: fakeStatus, amount: 675000, currency: 'NGN', reference: 'GW-PEND' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    try {
      const ordRes = await customerOrdersPost(
        makeJsonReq(
          'http://localhost/api/customer/orders',
          'POST',
          {
            businessId: restId,
            branchId: restBranchId,
            orderType: 'takeaway',
            paymentChoice: 'online_paystack',
            items: [{ productId: restDishId, quantity: 1 }],
          },
          customerCookie
        )
      );
      const ord = await ordRes.json();

      for (const st of ['pending', 'failed']) {
        fakeStatus = st;
        const ver = await customerVerifyPost(
          makeJsonReq(
            'http://localhost/api/customer/payments/verify',
            'POST',
            { orderId: ord.orderId, provider: 'paystack', gatewayRef: ord.paymentGateway.reference },
            customerCookie
          )
        );
        expect(ver.status).toBe(402);
        const vj = await ver.json();
        expect(vj.verified).toBe(false);
        expect(vj.receiptNumber).toBeUndefined();
      }

      const db = await getDb();
      const payCount = (
        (await db.prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE order_id = ?`).get(ord.orderId)) as { cnt: number }
      ).cnt;
      expect(payCount).toBe(0);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('8. Refunds are processed directly through the original business payment provider (not GNV)', async () => {
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    const refundAuthSeen: string[] = [];
    const refundUrlsSeen: string[] = [];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      refundUrlsSeen.push(url);
      refundAuthSeen.push(String((init?.headers as Record<string, string>)?.Authorization || ''));
      return new Response(
        JSON.stringify({ status: true, data: { id: 'PSK-RFD-REAL-889', status: 'processed' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    try {
      const rfdRes = await accountantRefundPost(
        makeJsonReq(
          `http://localhost/api/accountant/folios/${hotelBookingFolioId}/refund`,
          'POST',
          { amount: 5000, reason: 'Partial room night adjustment' },
          hotelCeoCookie
        ),
        { params: Promise.resolve({ id: hotelBookingFolioId }) }
      );
      expect(rfdRes.status).toBe(201);
      const rfdJson = await rfdRes.json();
      expect(rfdJson.providerRef).toBe('PSK-RFD-REAL-889');
      expect(refundUrlsSeen[0]).toBe('https://api.paystack.co/refund');
      expect(refundAuthSeen[0]).toBe(`Bearer ${hotelPaystackSecret}`);
      expect(refundAuthSeen[0]).not.toContain(gnvPaystackSecret);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('9. Business accounting & GNV subscription accounting remain completely separate', async () => {
    const hotelAcc = await (
      await accountantDashGet(makeJsonReq('http://localhost/api/accountant/dashboard', 'GET', undefined, hotelCeoCookie))
    ).json();
    const restAcc = await (
      await accountantDashGet(makeJsonReq('http://localhost/api/accountant/dashboard', 'GET', undefined, restCeoCookie))
    ).json();
    const hotelOv = await (
      await managerOverviewGet(makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, hotelCeoCookie))
    ).json();
    const saOv = await (
      await superAdminOverviewGet(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, superAdminCookie))
    ).json();

    // Hotel accounting includes ONLY hotel booking payment & refund, NEVER restaurant sales or GNV subscription fee (450,000)
    expect(hotelAcc.kpis.totalReceivedToday).toBe(hotelBookingTotal);
    expect(hotelAcc.kpis.totalReceivedToday).toBeLessThan(100000);
    expect(hotelOv.metrics).toBeTruthy();
    expect(Number(hotelOv.metrics.todayRevenue || hotelOv.metrics.monthRevenue || 0)).toBeLessThan(100000);

    // Restaurant accounting includes ONLY restaurant 6,750 sale
    expect(restAcc.kpis.totalReceivedToday).toBe(6750);

    // Super Admin GNV subscription revenue is strictly the NGN 450,000 plan fee, zero mixing with hotel/restaurant sales
    expect(saOv.kpis.grossRevenue).toBe(450000);
    expect(saOv.kpis.netRevenue).toBe(450000);
    expect(saOv.businessOwnedVolume.gnvRevenueShare).toBe(0);
    expect(saOv.businessOwnedVolume.accommodationVolume).toBe(hotelBookingTotal);
    expect(saOv.businessOwnedVolume.ordersAndServicesVolume).toBe(6750);
  });
});
