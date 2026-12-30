import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-prod-blockers-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.CRON_SECRET = 'prod_blocker_cron_secret_1234567890';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as authRegisterRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { POST as paymentSettingsPost } from '@/app/api/manager/payments/settings/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as qrOrderPost } from '@/app/api/public/qr/order/route';
import { POST as managerSubPost } from '@/app/api/manager/subscription/route';
import { POST as businessWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';
import { POST as subWebhookPost } from '@/app/api/webhooks/subscription/[provider]/route';
import { POST as uploadPost } from '@/app/api/upload/route';
import { GET as uploadGet } from '@/app/api/uploads/[filename]/route';
import { GET as cronClosingGet, POST as cronClosingPost } from '@/app/api/cron/closing/route';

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

// Valid minimal 1x1 binary PNG, JPEG & WebP buffers
const REAL_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const REAL_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const REAL_WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  0x56, 0x50, 0x38, 0x20, 0x18, 0x00, 0x00, 0x00,
]);

describe('HOSPITALITY OS — Production Blocker Resolution (Uploads, Real Payment Flows, Ownership & Crons)', () => {
  let superAdminCookie = '';
  let bizAId = '';
  let bizABranchId = '';
  let bizACeoCookie = '';
  let bizBId = '';
  let bizBCeoCookie = '';
  let kitchenDeptId = '';
  let menuProductId = '';
  let qrTableToken = '';
  let customerCookie = '';

  const uploadedPublicFilenames: string[] = [];
  const psSecretA = 'sk_test_business_a_placeholder';
  const psWebhookSecretA = 'whsec_test_business_a_placeholder';
  const psGnvPublic = 'pk_test_gnv_placeholder';
  const psGnvSecret = 'sk_test_gnv_placeholder_0123456789';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Register Hotel A
    const rA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Victoria Lagoon Resort',
        category: 'Hotels',
        businessEmail: 'info@victorialagoon.test',
        phone: '+2348041112233',
        address: '12 Akin Adesola',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Tunde Bello',
        ownerEmail: 'ceo@victorialagoon.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jA = await rA.json();
    bizAId = jA.business.id;
    bizABranchId = jA.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@victorialagoon.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizAId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Production blocker tests' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizAId }) }
    );
    bizACeoCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@victorialagoon.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Configure Business A Paystack Test Credentials + enable paystack method
    const saveGwRes = await paymentSettingsPost(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'save_gateway',
          provider: 'paystack',
          mode: 'test',
          publicKey: 'pk_test_0123456789abcdef0123456789abcdef',
          secretKey: psSecretA,
          webhookSecret: psWebhookSecretA,
          isEnabled: true,
        },
        bizACeoCookie
      )
    );
    expect(saveGwRes.status).toBe(200);

    const togglePaystack = await paymentSettingsPost(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'update_payment_method', methodKey: 'paystack', isEnabled: true },
        bizACeoCookie
      )
    );
    expect(togglePaystack.status).toBe(200);

    // Seed kitchen dept, product, QR table
    const kDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND type = 'kitchen' LIMIT 1`)
      .get(bizAId)) as { id: string };
    kitchenDeptId = kDept.id;
    menuProductId = 'prod_pb_suya';
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, purchase_price, selling_price, current_qty, is_available, is_active)
         VALUES (?, ?, ?, ?, 'Suya Platter', 'PB-SUYA-01', 'prepared_food', 3000, 10000, 50, 1, 1)`
      )
      .run(menuProductId, bizAId, bizABranchId, kitchenDeptId);

    qrTableToken = 'qr_pb_table_1';
    await db
      .prepare(
        `INSERT INTO tables (id, business_id, branch_id, table_number, capacity, status, qr_token)
         VALUES ('tbl_pb_1', ?, ?, 'T-PB-1', 4, 'available', ?)`
      )
      .run(bizAId, bizABranchId, qrTableToken);

    // Register Hotel B
    const rB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Eko Crest Suites',
        category: 'Hotels',
        businessEmail: 'info@ekocrest.test',
        phone: '+2348049998877',
        address: '4 Broad St',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Adaeze Nwosu',
        ownerEmail: 'ceo@ekocrest.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jB = await rB.json();
    bizBId = jB.business.id;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@ekocrest.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizBId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Tenant isolation upload test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizBId }) }
    );
    bizBCeoCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@ekocrest.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Register Customer
    const cReg = await authRegisterRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Kunle Diner',
        email: 'kunle.pb@example.com',
        phone: '+2348051122334',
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
      for (const fn of uploadedPublicFilenames) {
        fs.rmSync(path.resolve(process.cwd(), 'data', 'uploads', fn), { force: true });
      }
      if (bizAId) {
        fs.rmSync(path.resolve(process.cwd(), '.private_storage', 'tenant_files', bizAId), {
          recursive: true,
          force: true,
        });
      }
    } catch {
      // ignore cleanup
    }
  });

  it('Priority 1A: Blocks disguised SVG/HTML payloads & oversized files using real binary magic-byte inspection', async () => {
    // Disguised XSS SVG claiming MIME image/png and filename evil.png
    const spoofFd = new FormData();
    spoofFd.append(
      'file',
      new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert("xss")</script></svg>'], {
        type: 'image/png',
      }),
      'evil.png'
    );
    const spoofRes = await uploadPost(
      new NextRequest('http://localhost/api/upload', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: spoofFd,
      })
    );
    expect(spoofRes.status).toBe(400);
    expect((await spoofRes.json()).error).toMatch(/magic|invalid|blocked|unsafe|png/i);

    // Oversized > 5MB file rejected
    const bigBuf = Buffer.concat([REAL_PNG_BYTES, Buffer.alloc(5 * 1024 * 1024 + 50)]);
    const bigFd = new FormData();
    bigFd.append('file', new Blob([bigBuf], { type: 'image/png' }), 'huge.png');
    const bigRes = await uploadPost(
      new NextRequest('http://localhost/api/upload', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: bigFd,
      })
    );
    expect(bigRes.status).toBe(400);
  });

  it('Priority 1B: Accepts valid binary PNG/JPEG/WebP, uses CSPRNG filenames, blocks path traversal & secures private transfer proofs', async () => {
    for (const [blob, name, mime] of [
      [new Blob([REAL_PNG_BYTES], { type: 'image/png' }), 'logo.png', 'image/png'],
      [new Blob([REAL_JPEG_BYTES], { type: 'image/jpeg' }), 'room.jpg', 'image/jpeg'],
      [new Blob([REAL_WEBP_BYTES], { type: 'image/webp' }), 'dish.webp', 'image/webp'],
    ] as Array<[Blob, string, string]>) {
      const fd = new FormData();
      fd.append('file', blob, name);
      const up = await uploadPost(
        new NextRequest('http://localhost/api/upload', {
          method: 'POST',
          headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
          body: fd,
        })
      );
      expect(up.status).toBe(201);
      const j = await up.json();
      expect(j.mimeType).toBe(mime);
      expect(j.filename).toMatch(new RegExp(`^${bizAId}-[a-f0-9]{24}\\.`));
      uploadedPublicFilenames.push(j.filename);

      const getRes = await uploadGet(
        new NextRequest(`http://localhost${j.url}`, { method: 'GET' }),
        { params: Promise.resolve({ filename: j.filename }) }
      );
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(getRes.headers.get('content-security-policy')).toContain('sandbox');
    }

    // Path traversal attempt rejected with 400
    const travRes = await uploadGet(
      new NextRequest('http://localhost/api/uploads/..%2Fpackage.json', { method: 'GET' }),
      { params: Promise.resolve({ filename: '..\\package.json' }) }
    );
    expect(travRes.status).toBe(400);

    // Private transfer proof requires authentication & enforces tenant isolation + signed URL + audit log
    const unauthPrivFd = new FormData();
    unauthPrivFd.append('file', new Blob([REAL_PNG_BYTES], { type: 'image/png' }), 'receipt.png');
    unauthPrivFd.append('purpose', 'transfer_proof');
    const unauthPriv = await uploadPost(
      new NextRequest('http://localhost/api/upload', { method: 'POST', body: unauthPrivFd })
    );
    expect(unauthPriv.status).toBe(401);

    const privFd = new FormData();
    privFd.append('file', new Blob([REAL_PNG_BYTES], { type: 'image/png' }), 'receipt.png');
    privFd.append('purpose', 'transfer_proof');
    const privUp = await uploadPost(
      new NextRequest('http://localhost/api/upload', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: privFd,
      })
    );
    expect(privUp.status).toBe(201);
    const pj = await privUp.json();
    expect(pj.visibility).toBe('private');
    expect(pj.signedUrl).toContain('sig=');

    // Verify encrypted at rest with HOS1 header
    const encDisk = fs.readFileSync(
      path.resolve(process.cwd(), '.private_storage', 'tenant_files', bizAId, `${pj.filename}.enc`)
    );
    expect(encDisk.subarray(0, 4).toString('ascii')).toBe('HOS1');

    // Authorized tenant download works
    const okPrivGet = await uploadGet(
      new NextRequest(`http://localhost${pj.signedUrl}`, {
        method: 'GET',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
      }),
      { params: Promise.resolve({ filename: pj.filename }) }
    );
    expect(okPrivGet.status).toBe(200);

    // Cross-tenant access blocked 403
    const crossPrivGet = await uploadGet(
      new NextRequest(`http://localhost${pj.signedUrl}`, {
        method: 'GET',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizBCeoCookie}` },
      }),
      { params: Promise.resolve({ filename: pj.filename }) }
    );
    expect(crossPrivGet.status).toBe(403);
  });

  it('Priority 2A: Paystack hosted checkout init + server verify across abandoned/pending/failed/successful & QR security (and rejects Flutterwave)', async () => {
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    process.env.GNV_PAYSTACK_PUBLIC_KEY = psGnvPublic;
    process.env.GNV_PAYSTACK_SECRET_KEY = psGnvSecret;

    let paystackVerifyStatus = 'abandoned';
    let lastInitAuth = '';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://api.paystack.co/transaction/initialize')) {
        lastInitAuth = String((init?.headers as Record<string, string>)?.Authorization || '');
        const isGnv = lastInitAuth.includes(psGnvSecret);
        return new Response(
          JSON.stringify({
            status: true,
            data: {
              authorization_url: isGnv
                ? 'https://checkout.paystack.com/gnv-sub-session-123'
                : 'https://checkout.paystack.com/sandbox-session-123',
              access_code: 'ac_test_123',
              reference: 'GW-MOCK-INIT',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('https://api.paystack.co/transaction/verify/')) {
        return new Response(
          JSON.stringify({
            status: true,
            data: {
              status: paystackVerifyStatus,
              amount: 1125000, // NGN 11,250 in kobo (10,000 + 7.5% tax + 5% service charge)
              currency: 'NGN',
              reference: url.split('/').pop(),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: 'not_found' }), { status: 404 });
    });

    try {
      // 1. Business customer order initializes Paystack hosted checkout without marking order paid
      const ordRes = await customerOrdersPost(
        makeJsonReq(
          'http://localhost/api/customer/orders',
          'POST',
          {
            businessId: bizAId,
            branchId: bizABranchId,
            orderType: 'takeaway',
            paymentChoice: 'online_paystack',
            items: [{ productId: menuProductId, quantity: 1 }],
          },
          customerCookie
        )
      );
      expect(ordRes.status).toBe(201);
      const ord = await ordRes.json();
      expect(ord.paymentStatus).toBe('unpaid');
      expect(ord.paymentGateway.requiresExternalRedirect).toBe(true);
      expect(ord.paymentGateway.authorizationUrl).toContain('checkout.paystack.com');

      // 2. Verify abandoned state -> rejected 402
      paystackVerifyStatus = 'abandoned';
      const abRes = await customerVerifyPost(
        makeJsonReq(
          'http://localhost/api/customer/payments/verify',
          'POST',
          { orderId: ord.orderId, provider: 'paystack', gatewayRef: ord.paymentGateway.reference },
          customerCookie
        )
      );
      expect(abRes.status).toBe(402);
      expect((await abRes.json()).status).toBe('abandoned');

      // 3. Verify pending state -> rejected 402
      paystackVerifyStatus = 'pending';
      const pendRes = await customerVerifyPost(
        makeJsonReq(
          'http://localhost/api/customer/payments/verify',
          'POST',
          { orderId: ord.orderId, provider: 'paystack', gatewayRef: ord.paymentGateway.reference },
          customerCookie
        )
      );
      expect(pendRes.status).toBe(402);
      expect((await pendRes.json()).status).toBe('pending');

      // 4. Verify failed state -> rejected 402
      paystackVerifyStatus = 'failed';
      const failRes = await customerVerifyPost(
        makeJsonReq(
          'http://localhost/api/customer/payments/verify',
          'POST',
          { orderId: ord.orderId, provider: 'paystack', gatewayRef: ord.paymentGateway.reference },
          customerCookie
        )
      );
      expect(failRes.status).toBe(402);
      expect((await failRes.json()).status).toBe('failed');

      // 5. Verify successful settlement -> marks paid + issues receipt
      paystackVerifyStatus = 'success';
      const okRes = await customerVerifyPost(
        makeJsonReq(
          'http://localhost/api/customer/payments/verify',
          'POST',
          { orderId: ord.orderId, provider: 'paystack', gatewayRef: ord.paymentGateway.reference },
          customerCookie
        )
      );
      expect(okRes.status).toBe(200);
      const okJson = await okRes.json();
      expect(okJson.verified).toBe(true);
      expect(okJson.transactionStatus).toBe('successful');
      expect(okJson.receiptNumber).toBeTruthy();

      // 6. GNV Subscription Paystack hosted checkout returns Paystack link using GNV keys (never business keys), and Flutterwave rejects cleanly
      const invRes = await managerSubPost(
        makeJsonReq(
          'http://localhost/api/manager/subscription',
          'POST',
          { action: 'create_invoice', planCode: 'professional', billingAction: 'renewal' },
          bizACeoCookie
        )
      );
      expect(invRes.status).toBe(201);
      const invId = (await invRes.json()).invoice.id;

      const rejectedFlwSub = await managerSubPost(
        makeJsonReq(
          'http://localhost/api/manager/subscription',
          'POST',
          { action: 'initiate_gateway', invoiceId: invId, provider: 'flutterwave' },
          bizACeoCookie
        )
      );
      expect(rejectedFlwSub.status).toBe(400);

      const subInitRes = await managerSubPost(
        makeJsonReq(
          'http://localhost/api/manager/subscription',
          'POST',
          { action: 'initiate_gateway', invoiceId: invId, provider: 'paystack' },
          bizACeoCookie
        )
      );
      expect(subInitRes.status).toBe(200);
      const subPay = (await subInitRes.json()).payment;
      expect(subPay.requiresExternalRedirect).toBe(true);
      expect(subPay.authorizationUrl).toContain('checkout.paystack.com/gnv-sub-session-123');
      expect(lastInitAuth).toBe(`Bearer ${psGnvSecret}`);

      // 7. QR order claiming payNow=true with Paystack MUST stay unpaid until verified!
      const qrRes = await qrOrderPost(
        makeJsonReq('http://localhost/api/public/qr/order', 'POST', {
          qrToken: qrTableToken,
          guestName: 'QR Paystack Guest',
          paymentMethod: 'paystack',
          payNow: true,
          items: [{ productId: menuProductId, quantity: 1 }],
        })
      );
      expect(qrRes.status).toBe(201);
      const qrJson = await qrRes.json();
      expect(qrJson.amountPaid).toBe(0);
      expect(qrJson.requiresPaymentVerification).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('Priority 2B: Enforces strict webhook Payment Ownership isolation & idempotent refund/abandoned states', async () => {
    const db = await getDb();
    // Create a paid order with folio for refund webhook test
    const paidOrderRes = await customerOrdersPost(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          orderType: 'takeaway',
          paymentChoice: 'online_paystack',
          items: [{ productId: menuProductId, quantity: 1 }],
        },
        customerCookie
      )
    );
    const paidOrd = await paidOrderRes.json();

    // 1. Ownership isolation: sending GNV subscription scope webhook to business customer route fails 400
    const crossSubBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: 'GNV-SUB-MIX', amount: 25000000, status: 'success', metadata: { scope: 'gnv_subscription', businessId: bizAId } },
    });
    const wrongCustEndpoint = await businessWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: crossSubBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(wrongCustEndpoint.status).toBe(400);

    // 2. Ownership isolation: sending business_customer scope webhook to GNV subscription route fails 400
    const crossCustBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: paidOrd.paymentGateway.reference, amount: 1125000, status: 'success', metadata: { scope: 'business_customer', businessId: bizAId } },
    });
    const wrongSubEndpoint = await subWebhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: crossCustBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(wrongSubEndpoint.status).toBe(400);

    // 3. Signed charge.success settles business customer order via Paystack webhook
    const settleBody = JSON.stringify({
      event: 'charge.success',
      data: {
        reference: paidOrd.paymentGateway.reference,
        amount: 1125000,
        status: 'success',
        metadata: { scope: 'business_customer', businessId: bizAId, orderId: paidOrd.orderId, folioId: paidOrd.folioId },
      },
    });
    const settleSig = crypto.createHmac('sha512', psWebhookSecretA).update(settleBody).digest('hex');
    const okSettle = await businessWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': settleSig },
        body: settleBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(okSettle.status).toBe(200);
    const okSettleJson = await okSettle.json();
    expect(okSettleJson.transactionStatus).toBe('successful');
    expect(okSettleJson.status).toBe('paid');

    // Verify GNV platform ledger NEVER mixed this business customer payment
    const gnvLedgerCount = (
      (await db.prepare(`SELECT COUNT(*) AS c FROM platform_subscription_ledger WHERE payment_ref = ?`).get(paidOrd.paymentGateway.reference)) as { c: number }
    ).c;
    expect(gnvLedgerCount).toBe(0);

    // 4. Signed refund.processed webhook records idempotent refund & updates order payment_status='refunded'
    const refundBody = JSON.stringify({
      event: 'refund.processed',
      data: {
        reference: paidOrd.paymentGateway.reference,
        amount: 1125000,
        status: 'refunded',
        metadata: { scope: 'business_customer', businessId: bizAId, orderId: paidOrd.orderId, folioId: paidOrd.folioId },
      },
    });
    const refundSig = crypto.createHmac('sha512', psWebhookSecretA).update(refundBody).digest('hex');
    const refundRes1 = await businessWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': refundSig },
        body: refundBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(refundRes1.status).toBe(200);
    const rj1 = await refundRes1.json();
    expect(rj1.status).toBe('refunded');
    expect(rj1.refundRef).toMatch(/^RFD-/);

    const ordAfterRefund = (await db
      .prepare(`SELECT payment_status FROM orders WHERE id = ?`)
      .get(paidOrd.orderId)) as { payment_status: string };
    expect(ordAfterRefund.payment_status).toBe('refunded');

    // Replay refund webhook -> strictly deduplicated
    const refundRes2 = await businessWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': refundSig },
        body: refundBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(refundRes2.status).toBe(200);
    expect((await refundRes2.json()).deduplicated).toBe(true);
  });

  it('Priority 4: /api/cron/closing requires CRON_SECRET and auto-closes overdue daily shifts idempotently', async () => {
    const db = await getDb();
    const overdueShiftId = newId('shf');
    await db
      .prepare(
        `INSERT INTO shifts (id, business_id, branch_id, department_id, business_date, status, scheduled_close_at)
         VALUES (?, ?, ?, ?, '2026-12-17', 'open', '2026-12-18T00:00:00.000Z')`
      )
      .run(overdueShiftId, bizAId, bizABranchId, kitchenDeptId);

    const unauth = await cronClosingGet(makeJsonReq('http://localhost/api/cron/closing', 'GET'));
    expect(unauth.status).toBe(401);

    const okRun = await cronClosingPost(
      makeJsonReq(
        'http://localhost/api/cron/closing',
        'POST',
        {},
        undefined,
        { authorization: `Bearer ${process.env.CRON_SECRET}` }
      )
    );
    expect(okRun.status).toBe(200);
    const j1 = await okRun.json();
    expect(j1.ok).toBe(true);
    expect(j1.closedShiftsCount).toBeGreaterThanOrEqual(1);

    const shiftRow = (await db.prepare(`SELECT status, close_type FROM shifts WHERE id = ?`).get(overdueShiftId)) as {
      status: string;
      close_type: string;
    };
    expect(shiftRow.status).toBe('closed');
    expect(shiftRow.close_type).toBe('automatically_closed');

    // Repeat cron run is cleanly idempotent
    const repeatRun = await cronClosingGet(
      makeJsonReq(
        'http://localhost/api/cron/closing',
        'GET',
        undefined,
        undefined,
        { authorization: `Bearer ${process.env.CRON_SECRET}` }
      )
    );
    expect(repeatRun.status).toBe(200);
    expect((await repeatRun.json()).closedShiftsCount).toBe(0);
  });
});
