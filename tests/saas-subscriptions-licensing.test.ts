import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-saas-sub-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.GNV_PAYSTACK_WEBHOOK_SECRET = 'wh_sec_gnv_test_key';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_gnv_demo_platform';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { hashPassword } from '@/lib/auth/crypto';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as registerCustomerRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as getSubRoute, POST as postSubRoute } from '@/app/api/manager/subscription/route';
import { POST as createEmployeeRoute } from '@/app/api/manager/employees/route';
import { POST as createBranchRoute } from '@/app/api/manager/branches/route';
import { POST as paymentSettingsRoute } from '@/app/api/manager/payments/settings/route';
import { POST as createExpenseRoute } from '@/app/api/manager/expenses/route';
import { POST as createDeptRoute } from '@/app/api/manager/departments/route';
import { POST as syncBatchRoute } from '@/app/api/sync/batch/route';
import { POST as subWebhookRoute } from '@/app/api/webhooks/subscription/[provider]/route';
import { GET as superAdminOverviewRoute } from '@/app/api/super-admin/overview/route';
import { GET as superAdminBizGetRoute, PATCH as superAdminBizPatchRoute } from '@/app/api/super-admin/businesses/[id]/route';
import { POST as superAdminPlansRoute } from '@/app/api/super-admin/plans/route';
import { POST as superAdminPaymentsRoute } from '@/app/api/super-admin/payments/route';
import { verifyBusinessLicenceServerSide } from '@/lib/saas/licensing';
import { runSubscriptionLifecycleSweep } from '@/lib/saas/maintenance';
import { addCalendarYears } from '@/lib/saas/subscriptions';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string, headers?: Record<string, string>) {
  const h: Record<string, string> = { 'content-type': 'application/json', ...(headers || {}) };
  if (cookie) h.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('GNV Hospitality Management — SaaS Subscription, Licensing, Renewal & Super Admin Suite', () => {
  let superAdminCookie = '';
  let supportAdminCookie = '';
  let customerCookie = '';

  let hotel1Id = '';
  let hotel1BranchId = '';
  let hotel1Cookie = '';
  let hotel1InvoiceId = '';

  let hotel2Id = '';
  let hotel2Cookie = '';
  let hotel2InvoiceId = '';

  let hotel3Id = '';
  let hotel3Cookie = '';
  let hotel3InvoiceId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    // Login Super Admin & Support Admin
    const saRes = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'superadmin@gnvworldwide.com',
        password: 'GnvSuperAdmin2027!',
      })
    );
    expect(saRes.status).toBe(200);
    expect((await saRes.json()).redirectTo).toBe('/super-admin');
    superAdminCookie = saRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const supRes = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'supportadmin@gnvworldwide.com',
        password: 'GnvSuperAdmin2027!',
      })
    );
    expect(supRes.status).toBe(200);
    supportAdminCookie = supRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const custRes = await registerCustomerRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Guest Tester',
        email: 'guest.sub@test.com',
        password: 'Password123!',
      })
    );
    customerCookie = custRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1-3 & 20-23. Super Admin creates Promo, Tenant registers on Essential (pending_payment blocks ops, customer/non-admin blocked from Super Admin)', async () => {
    // Customer and Support Admin role enforcement
    const custDenied = await superAdminOverviewRoute(
      makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, customerCookie)
    );
    expect(custDenied.status).toBe(403);

    const supportCreatePromoDenied = await superAdminPlansRoute(
      makeJsonReq(
        'http://localhost/api/super-admin/plans',
        'POST',
        { kind: 'promo', code: 'BAD', title: 'X', discountType: 'percentage', discountValue: 5 },
        supportAdminCookie
      )
    );
    expect(supportCreatePromoDenied.status).toBe(403);

    // Super Admin creates promo code GNV10
    const promoRes = await superAdminPlansRoute(
      makeJsonReq(
        'http://localhost/api/super-admin/plans',
        'POST',
        {
          kind: 'promo',
          code: 'GNV10',
          title: '10% Launch Offer',
          discountType: 'percentage',
          discountValue: 10,
          maxRedemptions: 20,
        },
        superAdminCookie
      )
    );
    expect(promoRes.status).toBe(201);

    // Hotel 1 registers selecting Essential plan + promo GNV10
    const reg1 = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Alpha Palm Hotel',
        category: 'Hotels',
        address: '10 Bourdillon Rd',
        city: 'Lagos',
        ownerName: 'Adaeze Alpha',
        ownerEmail: 'ceo@alphapalm.test',
        ownerPassword: 'Password123!',
        planCode: 'essential',
        promoCode: 'GNV10',
      })
    );
    expect(reg1.status).toBe(201);
    const d1 = await reg1.json();
    hotel1Id = d1.business.id;
    hotel1BranchId = d1.business.primaryBranchId;
    hotel1Cookie = reg1.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    hotel1InvoiceId = d1.subscription.invoice.id;

    expect(d1.redirectTo).toBe('/manager?tab=subscription');
    expect(d1.subscription.status).toBe('pending_payment');
    expect(d1.subscription.invoice.totalAmount).toBe(225000); // 250,000 - 10%
    expect(d1.subscription.licenceNumber).toMatch(/^GNV-HM-\d{4}-\d{5}$/);

    // Operations blocked while pending_payment
    const deptBlocked = await createDeptRoute(
      makeJsonReq('http://localhost/api/manager/departments', 'POST', { branchId: hotel1BranchId, name: 'Spa', type: 'spa' }, hotel1Cookie)
    );
    expect(deptBlocked.status).toBe(402);

    // CEO also cannot access Super Admin
    const ceoDenied = await superAdminOverviewRoute(
      makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, hotel1Cookie)
    );
    expect(ceoDenied.status).toBe(403);
  });

  it('4 & 8-9 & 22. Failed Paystack stays restricted; Verified Paystack activates subscription, issues licence & increments platform ledger separately', async () => {
    // Initiate Paystack for Hotel 1
    const initRes = await postSubRoute(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', {
        action: 'initiate_gateway',
        invoiceId: hotel1InvoiceId,
        provider: 'paystack',
      }, hotel1Cookie)
    );
    expect(initRes.status).toBe(200);
    const { payment } = await initRes.json();

    // Failed verification does NOT activate
    const failRes = await postSubRoute(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', {
        action: 'verify_gateway',
        paymentRef: payment.paymentRef,
        simulatedSuccess: false,
      }, hotel1Cookie)
    );
    expect((await failRes.json()).verified).toBe(false);

    // Re-initiate & verify success
    const init2Res = await postSubRoute(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', {
        action: 'initiate_gateway',
        invoiceId: hotel1InvoiceId,
        provider: 'paystack',
      }, hotel1Cookie)
    );
    const pay2 = (await init2Res.json()).payment;
    const okRes = await postSubRoute(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', {
        action: 'verify_gateway',
        paymentRef: pay2.paymentRef,
        confirmSandbox: true,
        simulatedSuccess: true,
      }, hotel1Cookie)
    );
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.verified).toBe(true);
    expect(okJson.receiptNumber).toMatch(/^GNV-RCP-/);
    expect(okJson.summary.subscription.status).toBe('active');

    // Server-side cryptographic licence check passes
    const licCheck = await verifyBusinessLicenceServerSide(await getDb(), hotel1Id, okJson.licenceNumber);
    expect(licCheck.valid).toBe(true);

    // Platform ledger recorded it separately from hotel payments
    const db = await getDb();
    const psl = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM platform_subscription_ledger WHERE business_id = ? AND status = 'paid'`)
      .get(hotel1Id)) as { cnt: number };
    expect(psl.cnt).toBe(1);
    const hotelPay = (await db.prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE business_id = ?`).get(hotel1Id)) as { cnt: number };
    expect(hotelPay.cnt).toBe(0);
  });

  it('16-19. Enforces Essential staff cap (3 non-owner staff), branch cap (1), feature restrictions, and tenant isolation', async () => {
    // Verified CEO owner is exempt from paid staff seats; add 3 non-owner staff (total 3/3 = limit)
    for (const i of [1, 2, 3]) {
      const r = await createEmployeeRoute(
        makeJsonReq(
          'http://localhost/api/manager/employees',
          'POST',
          { fullName: `Staff ${i}`, email: `staff${i}@alphapalm.test`, password: 'Password123!', role: 'receptionist', branchId: hotel1BranchId },
          hotel1Cookie
        )
      );
      expect(r.status).toBe(201);
    }

    // 4th non-owner staff blocked by Essential limit (3 max)
    const fourth = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        { fullName: 'Staff 4', email: 'staff4@alphapalm.test', password: 'Password123!', role: 'waiter', branchId: hotel1BranchId },
        hotel1Cookie
      )
    );
    expect(fourth.status).toBe(403);
    expect((await fourth.json()).code).toBe('STAFF_LIMIT_REACHED');

    // 2nd branch blocked by Essential limit (1 max)
    const br2 = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        { name: 'Abuja Annex', address: '9 Maitama', city: 'Abuja' },
        hotel1Cookie
      )
    );
    expect(br2.status).toBe(403);
    expect((await br2.json()).code).toBe('BRANCH_LIMIT_REACHED');

    // Essential lacks payment_integrations, expense_management & offline_mode
    const payGate = await paymentSettingsRoute(
      makeJsonReq('http://localhost/api/manager/payments/settings', 'POST', { action: 'toggle_method', methodKey: 'cash', isEnabled: true }, hotel1Cookie)
    );
    expect(payGate.status).toBe(403);
    expect((await payGate.json()).code).toBe('PLAN_FEATURE_RESTRICTED');

    const expGate = await createExpenseRoute(
      makeJsonReq('http://localhost/api/manager/expenses', 'POST', { amount: 5000, description: 'Diesel', branchId: hotel1BranchId }, hotel1Cookie)
    );
    expect(expGate.status).toBe(403);

    // Offline sync also gated to Enterprise+
    const syncGate = await syncBatchRoute(
      makeJsonReq('http://localhost/api/sync/batch', 'POST', { items: [{ clientTxId: 'tx_1', type: 'pos_order', createdAt: new Date().toISOString(), payload: {} }] }, hotel1Cookie)
    );
    expect(syncGate.status).toBe(403);
  });

  it('5 & 21. Paystack Webhook HMAC activation + duplicate webhook idempotency (plus cross-tenant isolation & Flutterwave rejection)', async () => {
    const reg2 = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Beta Bistro Lounge',
        category: 'Restaurants',
        address: '4 Admiralty Way',
        city: 'Lagos',
        ownerName: 'Bola Beta',
        ownerEmail: 'ceo@betabistro.test',
        ownerPassword: 'Password123!',
        planCode: 'professional',
      })
    );
    const d2 = await reg2.json();
    hotel2Id = d2.business.id;
    hotel2Cookie = reg2.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    hotel2InvoiceId = d2.subscription.invoice.id;

    // Cross-tenant check: Hotel 1 cannot initiate payment for Hotel 2's invoice
    const crossInit = await postSubRoute(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', {
        action: 'initiate_gateway',
        invoiceId: hotel2InvoiceId,
        provider: 'paystack',
      }, hotel1Cookie)
    );
    expect(crossInit.status).toBe(404);

    // Explicit Flutterwave gateway request is rejected cleanly
    const flwRejected = await postSubRoute(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', {
        action: 'initiate_gateway',
        invoiceId: hotel2InvoiceId,
        provider: 'flutterwave',
      }, hotel2Cookie)
    );
    expect(flwRejected.status).toBe(400);

    // Hotel 2 initiates Paystack
    const initRes = await postSubRoute(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', {
        action: 'initiate_gateway',
        invoiceId: hotel2InvoiceId,
        provider: 'paystack',
      }, hotel2Cookie)
    );
    expect(initRes.status).toBe(200);
    const { payment } = await initRes.json();

    const psBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: payment.paymentRef, status: 'success', amount: 45000000, currency: 'NGN' },
    });
    const validSig = crypto
      .createHmac('sha512', process.env.GNV_PAYSTACK_WEBHOOK_SECRET || 'wh_sec_gnv_test_key')
      .update(psBody)
      .digest('hex');

    // Invalid signature rejected
    const badWh = await subWebhookRoute(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': 'wrong_sig' },
        body: psBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(badWh.status).toBe(401);

    const missingSignatureWh = await subWebhookRoute(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: psBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(missingSignatureWh.status).toBe(401);

    const wrongAmountBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: payment.paymentRef, status: 'success', amount: 1, currency: 'NGN' },
    });
    const wrongAmountSig = crypto
      .createHmac('sha512', process.env.GNV_PAYSTACK_WEBHOOK_SECRET || 'wh_sec_gnv_test_key')
      .update(wrongAmountBody)
      .digest('hex');
    const wrongAmountWh = await subWebhookRoute(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': wrongAmountSig },
        body: wrongAmountBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(wrongAmountWh.status).toBe(400);

    const okWh1 = await subWebhookRoute(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': validSig },
        body: psBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(okWh1.status).toBe(200);
    const wh1Json = await okWh1.json();
    expect(wh1Json.paid).toBe(true);
    expect(wh1Json.licenceNumber).toMatch(/^GNV-HM-/);

    // Duplicate webhook deduplicated cleanly!
    const okWh2 = await subWebhookRoute(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': validSig },
        body: psBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect((await okWh2.json()).deduplicated).toBe(true);
  });

  it('6-7. Bank transfer stays pending_verification until GNV Super Admin verifies it', async () => {
    const reg3 = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Gamma Suites Enugu',
        category: 'Hotels',
        address: '12 GRA',
        city: 'Enugu',
        ownerName: 'Chidi Gamma',
        ownerEmail: 'ceo@gammasuites.test',
        ownerPassword: 'Password123!',
        planCode: 'enterprise',
      })
    );
    const d3 = await reg3.json();
    hotel3Id = d3.business.id;
    hotel3Cookie = reg3.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    hotel3InvoiceId = d3.subscription.invoice.id;

    const trfRes = await postSubRoute(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', {
        action: 'submit_bank_transfer',
        invoiceId: hotel3InvoiceId,
        senderName: 'Gamma Suites Ltd',
        senderBank: 'Zenith Bank',
      }, hotel3Cookie)
    );
    expect(trfRes.status).toBe(201);
    const { transfer } = await trfRes.json();

    // Still pending_payment until Super Admin confirms!
    const beforeSummary = await (
      await getSubRoute(makeJsonReq('http://localhost/api/manager/subscription', 'GET', undefined, hotel3Cookie))
    ).json();
    expect(beforeSummary.subscription.status).toBe('pending_payment');

    // Super Admin verifies bank transfer
    const approveRes = await superAdminPaymentsRoute(
      makeJsonReq(
        'http://localhost/api/super-admin/payments',
        'POST',
        { action: 'review_transfer', paymentId: transfer.paymentId, decision: 'approve', notes: 'Confirmed on Zenith statement' },
        superAdminCookie
      )
    );
    expect(approveRes.status).toBe(200);
    const afterSummary = await (
      await getSubRoute(makeJsonReq('http://localhost/api/manager/subscription', 'GET', undefined, hotel3Cookie))
    ).json();
    expect(afterSummary.subscription.status).toBe('active');
    expect(afterSummary.subscription.planCode).toBe('enterprise');
  });

  it('10-15. Calendar leap-year math, early renewal preservation, grace period, auto-expiry, suspension, reactivation & revenue reporting', async () => {
    // Leap-year date test: Feb 29, 2028 + 1 year = Feb 28, 2029
    const leap = addCalendarYears('2028-02-29T12:00:00.000Z', 1);
    expect(leap.toISOString().slice(0, 10)).toBe('2029-02-28');

    // Early renewal on Hotel 1 extends FROM existing expiry date (adds +1 year, does NOT shorten!)
    const db = await getDb();
    const h1Before = (await db.prepare(`SELECT expires_at FROM subscriptions WHERE business_id = ?`).get(hotel1Id)) as {
      expires_at: string;
    };
    const expectedExtendedYear = addCalendarYears(h1Before.expires_at, 1).toISOString().slice(0, 10);

    const renInvRes = await postSubRoute(
      makeJsonReq(
        'http://localhost/api/manager/subscription',
        'POST',
        { action: 'create_invoice', planCode: 'essential', billingAction: 'renewal' },
        hotel1Cookie
      )
    );
    const renInvId = (await renInvRes.json()).invoice.id;
    const initRen = await (
      await postSubRoute(
        makeJsonReq(
          'http://localhost/api/manager/subscription',
          'POST',
          { action: 'initiate_gateway', invoiceId: renInvId, provider: 'paystack' },
          hotel1Cookie
        )
      )
    ).json();
    await postSubRoute(
      makeJsonReq(
        'http://localhost/api/manager/subscription',
        'POST',
        { action: 'verify_gateway', paymentRef: initRen.payment.paymentRef, confirmSandbox: true, simulatedSuccess: true },
        hotel1Cookie
      )
    );
    const h1After = (await db.prepare(`SELECT expires_at FROM subscriptions WHERE business_id = ?`).get(hotel1Id)) as {
      expires_at: string;
    };
    expect(h1After.expires_at.slice(0, 10)).toBe(expectedExtendedYear);

    // Grace period & automatic expiry simulation on Hotel 2
    const now = new Date();
    const expired2DaysAgo = new Date(now.getTime() - 2 * 86_400_000).toISOString();
    const graceEndsIn5Days = new Date(now.getTime() + 5 * 86_400_000).toISOString();
    await db
      .prepare(`UPDATE subscriptions SET expires_at = ?, grace_ends_at = ?, status = 'active' WHERE business_id = ?`)
      .run(expired2DaysAgo, graceEndsIn5Days, hotel2Id);

    const sweepGrace = await runSubscriptionLifecycleSweep(db, now);
    expect(sweepGrace.movedToGrace).toBeGreaterThanOrEqual(1);
    const h2Grace = (await db.prepare(`SELECT status FROM subscriptions WHERE business_id = ?`).get(hotel2Id)) as { status: string };
    expect(h2Grace.status).toBe('grace_period');

    // Past grace end -> automatic expiry restricts operations while preserving data
    const futureAfterGrace = new Date(now.getTime() + 8 * 86_400_000);
    const sweepExp = await runSubscriptionLifecycleSweep(db, futureAfterGrace);
    expect(sweepExp.movedToExpired).toBeGreaterThanOrEqual(1);
    const h2Expired = (await db.prepare(`SELECT status FROM subscriptions WHERE business_id = ?`).get(hotel2Id)) as { status: string };
    expect(h2Expired.status).toBe('expired');

    // Operations rejected while expired, but renewal portal remains accessible
    const blockedOp = await createExpenseRoute(
      makeJsonReq('http://localhost/api/manager/expenses', 'POST', { amount: 1000, description: 'Blocked' }, hotel2Cookie)
    );
    expect(blockedOp.status).toBe(402);
    const stillCanViewSub = await getSubRoute(
      makeJsonReq('http://localhost/api/manager/subscription', 'GET', undefined, hotel2Cookie)
    );
    expect(stillCanViewSub.status).toBe(200);

    // Super Admin suspends Hotel 3, then reactivates with recorded reason
    const suspendRes = await superAdminBizPatchRoute(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${hotel3Id}`,
        'PATCH',
        { action: 'suspend', reason: 'Compliance audit review' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: hotel3Id }) }
    );
    expect(suspendRes.status).toBe(200);
    const h3Detail = await (
      await superAdminBizGetRoute(
        makeJsonReq(`http://localhost/api/super-admin/businesses/${hotel3Id}`, 'GET', undefined, superAdminCookie),
        { params: Promise.resolve({ id: hotel3Id }) }
      )
    ).json();
    expect(h3Detail.licenceVerification.valid).toBe(false);

    const reactivateRes = await superAdminBizPatchRoute(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${hotel3Id}`,
        'PATCH',
        { action: 'reactivate', reason: 'Audit cleared' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: hotel3Id }) }
    );
    expect(reactivateRes.status).toBe(200);

    // Super Admin revenue totals reflect verified payments (Hotel 1 initial 225k + renewal 250k + Hotel 2 450k + Hotel 3 850k = 1,775,000)
    const saOv = await (
      await superAdminOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, superAdminCookie))
    ).json();
    expect(saOv.kpis.netRevenue).toBe(1775000);
    expect(saOv.kpis.totalBusinesses).toBe(3);
  });
});
