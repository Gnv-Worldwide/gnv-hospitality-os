import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase6a6-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'phase6a6-test-strong-auth-secret-32chars';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { encryptSecret } from '@/lib/auth/crypto';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import {
  getRealtimeTopicForBranch,
  getRealtimeTopicForBusiness,
  getRealtimeTopicForDepartment,
  getRealtimeTopicForRider,
} from '@/lib/events/bus';
import { recoverStaleRefundOperations } from '@/lib/domain/refund-recovery';
import { POST as businessesRegisterPost } from '@/app/api/businesses/register/route';
import { POST as customerRegisterPost } from '@/app/api/auth/register/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as accountantFolioRefundPost } from '@/app/api/accountant/folios/[id]/refund/route';
import { POST as customerWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';
import { POST as subWebhookPost } from '@/app/api/webhooks/subscription/[provider]/route';
import { GET as realtimeTokenGet } from '@/app/api/realtime/token/route';
import { GET as cronRefundRecoveryGet } from '@/app/api/cron/refund-recovery/route';
import { GET as cronClosingGet } from '@/app/api/cron/closing/route';

function makeReq(url: string, method: string, body?: unknown, cookie?: string, extraHeaders?: Record<string, string>) {
  const headers: Record<string, string> = { ...(extraHeaders || {}) };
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

describe('Phase 6A.6: Consolidated Release Readiness, Cron Recovery & Realtime Security', () => {
  let bizAId = '';
  let branchA1Id = '';
  let branchA2Id = '';
  let deptA1Id = '';
  let deptA2Id = '';
  let prodA1Id = '';

  let bizBId = '';
  let branchBId = '';
  let deptBId = '';

  let ceoACookie = '';
  let companyManagerCookie = '';
  let strippedManagerCookie = '';
  let branch1ManagerCookie = '';
  let riderA1Cookie = '';
  let riderId = '';
  let customerCookie = '';

  const paystackSecretA = 'sk_live_p6a6_crown_secret_1234';
  const paystackWebhookA = 'whsec_p6a6_crown_webhook_1234';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const regA = await (
      await businessesRegisterPost(
        makeReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Crown Court Resorts',
          category: 'Restaurants',
          address: '1 Ikoyi Crescent',
          city: 'Lagos',
          state: 'Lagos',
          ownerName: 'Femi Crown',
          ownerEmail: 'ceo@crowncourt.test',
          ownerPhone: '+2348051116601',
          ownerPassword: 'CrownPassword6A6!',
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
        makeReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Zuma Terrace Grill',
          category: 'Restaurants',
          address: '90 Maitama',
          city: 'Abuja',
          state: 'FCT',
          ownerName: 'Sadiq Zuma',
          ownerEmail: 'ceo@zumaterrace.test',
          ownerPhone: '+2348051116602',
          ownerPassword: 'ZumaPassword6A6!',
          ownerDateOfBirth: '1988-05-14',
          startMode: 'trial',
          requireEmailVerification: false,
        })
      )
    ).json();
    bizBId = regB.business.id;
    branchBId = regB.business.primaryBranchId;

    await db
      .prepare(
        `INSERT INTO payment_provider_configs
         (id, business_id, provider, public_key, secret_key_encrypted, webhook_secret_encrypted, is_enabled, mode, connection_status)
         VALUES (?, ?, 'paystack', 'pk_live_p6a6_crown', ?, ?, 1, 'live', 'verified')`
      )
      .run(newId('ppc'), bizAId, encryptSecret(paystackSecretA), encryptSecret(paystackWebhookA));

    branchA2Id = newId('br');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, is_primary, is_active)
         VALUES (?, ?, 'Crown Victoria Island', 'CVI', '10 Adeola', 'Lagos', 'Lagos', 'Nigeria', 0, 1)`
      )
      .run(branchA2Id, bizAId);

    deptA1Id = ((await db.prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? LIMIT 1`).get(bizAId, branchA1Id)) as { id: string }).id;
    deptA2Id = newId('dpt');
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'CVI Lounge', 'bar')`)
      .run(deptA2Id, bizAId, branchA2Id);

    deptBId = ((await db.prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`).get(bizBId)) as { id: string }).id;

    prodA1Id = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Crown Snapper Fillet', 'CSF-1', 'prepared_food', 'plate', 4000, 10000, 100, 100, 1)`
      )
      .run(prodA1Id, bizAId, branchA1Id, deptA1Id);

    const ceoRow = (await db
      .prepare(`SELECT user_id FROM employees WHERE business_id = ? AND role = 'ceo' LIMIT 1`)
      .get(bizAId)) as { user_id: string };
    ceoACookie = `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: ceoRow.user_id, businessId: bizAId, branchId: branchA1Id, deviceInfo: 't' })).signedCookie}`;

    const mkStaff = async (email: string, name: string, role: keyof typeof ROLE_DEFAULT_PERMISSIONS, perms: string[]) => {
      const uid = newId('usr');
      await db
        .prepare(`INSERT INTO users (id, email, full_name, password_hash, portal_type, email_verified) VALUES (?, ?, ?, 'h', 'staff', 1)`)
        .run(uid, email, name);
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, employee_code, role, permissions_json, status)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'active')`
        )
        .run(newId('emp'), uid, bizAId, branchA1Id, `E-${uid.slice(-5)}`, role, JSON.stringify(perms));
      return {
        uid,
        cookie: `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: uid, businessId: bizAId, branchId: branchA1Id, deviceInfo: 't' })).signedCookie}`,
      };
    };

    companyManagerCookie = (await mkStaff('mgr@crowncourt.test', 'GM Crown', 'manager', ROLE_DEFAULT_PERMISSIONS.manager)).cookie;
    strippedManagerCookie = (
      await mkStaff('stripped@crowncourt.test', 'Stripped GM', 'manager', [PERMISSIONS.POS_ORDERS_VIEW])
    ).cookie;
    branch1ManagerCookie = (await mkStaff('bm1@crowncourt.test', 'BM1 Crown', 'branch_manager', ROLE_DEFAULT_PERMISSIONS.branch_manager)).cookie;

    const rUser = await mkStaff('rider@crowncourt.test', 'Rider Crown', 'rider', ROLE_DEFAULT_PERMISSIONS.rider);
    riderId = newId('rdr');
    await db
      .prepare(
        `INSERT INTO riders (id, rider_ref, user_id, business_id, branch_id, rider_type, full_name, phone, is_approved, account_status, availability_status)
         VALUES (?, 'RDR-6A6-01', ?, ?, ?, 'business_owned', 'Rider Crown', '+2348059990001', 1, 'active', 'available')`
      )
      .run(riderId, rUser.uid, bizAId, branchA1Id);
    riderA1Cookie = `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: rUser.uid, businessId: bizAId, branchId: branchA1Id, deviceInfo: 't' })).signedCookie}`;

    const cust = await (
      await customerRegisterPost(
        makeReq('http://localhost/api/auth/register', 'POST', {
          fullName: 'Amaka Guest',
          email: 'amaka.p6a6@test.com',
          phone: '+2348093334445',
          password: 'CustomerPass6A6!',
        })
      )
    ).json();
    customerCookie = `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: cust.user.id, deviceInfo: 't' })).signedCookie}`;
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

  async function createPaidOrder(refCode: string) {
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://api.paystack.co/transaction/initialize')) {
        return new Response(
          JSON.stringify({ status: true, data: { authorization_url: 'https://checkout.paystack.com/q', reference: refCode } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('https://api.paystack.co/transaction/verify/')) {
        return new Response(
          JSON.stringify({ status: true, data: { status: 'success', amount: 1125000, currency: 'NGN', reference: refCode } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    try {
      const ord = await (
        await customerOrdersPost(
          makeReq(
            'http://localhost/api/customer/orders',
            'POST',
            {
              businessId: bizAId,
              branchId: branchA1Id,
              orderType: 'takeaway',
              paymentChoice: 'online_paystack',
              items: [{ productId: prodA1Id, quantity: 1 }],
            },
            customerCookie
          )
        )
      ).json();
      const ver = await customerVerifyPost(
        makeReq(
          'http://localhost/api/customer/payments/verify',
          'POST',
          { orderId: ord.orderId, provider: 'paystack', gatewayRef: ord.paymentGateway.reference },
          customerCookie
        )
      );
      expect(ver.status).toBe(200);
      return ord as { orderId: string; folioId: string; totalAmount: number };
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  }

  it('1. Dedicated /api/cron/refund-recovery requires CRON_SECRET, recovers stale locks & prevents overlapping runs without disturbing closing cron', async () => {
    const db = await getDb();
    vi.stubEnv('CRON_SECRET', 'phase6a6-strong-cron-secret-24ch');

    // Unauthenticated & bad secret rejected (401)
    expect((await cronRefundRecoveryGet(makeReq('http://localhost/api/cron/refund-recovery', 'GET'))).status).toBe(401);
    expect(
      (
        await cronRefundRecoveryGet(
          makeReq('http://localhost/api/cron/refund-recovery', 'GET', undefined, undefined, {
            authorization: 'Bearer wrong-secret',
          })
        )
      ).status
    ).toBe(401);

    const ord = await createPaidOrder('PSK-P6A6-CRON-1');
    const opKey = `rfd:${ord.folioId}:cron-stale-1`;
    await db
      .prepare(
        `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, status, response_json)
         VALUES (?, ?, ?, 'folio_refund', ?, 'processing', ?)`
      )
      .run(
        newId('syn'),
        bizAId,
        opKey,
        ord.folioId,
        JSON.stringify({
          operationKey: opKey,
          folioId: ord.folioId,
          paymentMethod: 'paystack',
          amount: ord.totalAmount,
          reason: 'Cron dedicated recovery',
          origRef: 'PSK-P6A6-CRON-1',
          processingStartedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
        })
      );

    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    let postCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.paystack.co/refund') {
        postCalls += 1;
        return new Response(JSON.stringify({ status: true }), { status: 200 });
      }
      if (url.startsWith('https://api.paystack.co/refund?transaction=PSK-P6A6-CRON-1')) {
        await new Promise((r) => setTimeout(r, 40));
        return new Response(
          JSON.stringify({ status: true, data: [{ id: 'RFD-CRON-6A6', status: 'processed', amount: 1125000 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    try {
      // Overlapping calls: one executes recovery, second returns overlapSkipped: true
      const [sweep1, sweep2] = await Promise.all([
        recoverStaleRefundOperations(db, { includePendingReconciliation: true, limit: 10 }),
        recoverStaleRefundOperations(db, { includePendingReconciliation: true, limit: 10 }),
      ]);
      expect(sweep1.overlapSkipped || sweep2.overlapSkipped).toBe(true);
      expect(sweep1.recoveredCompleted + sweep2.recoveredCompleted).toBe(1);
      expect(postCalls).toBe(0);

      // Dedicated endpoint executes cleanly
      const epRes = await cronRefundRecoveryGet(
        makeReq('http://localhost/api/cron/refund-recovery?limit=15', 'GET', undefined, undefined, {
          authorization: 'Bearer phase6a6-strong-cron-secret-24ch',
        })
      );
      expect(epRes.status).toBe(200);
      expect((await epRes.json()).ok).toBe(true);

      // Existing daily closing cron remains intact & unaffected
      const closeRes = await cronClosingGet(
        makeReq('http://localhost/api/cron/closing', 'GET', undefined, undefined, {
          authorization: 'Bearer phase6a6-strong-cron-secret-24ch',
        })
      );
      expect(closeRes.status).toBe(200);
      expect((await closeRes.json()).ok).toBe(true);

      const folio = (await db
        .prepare(`SELECT total_paid, total_refunded FROM customer_folios WHERE id = ?`)
        .get(ord.folioId)) as { total_paid: number; total_refunded: number };
      expect(folio.total_paid).toBe(0);
      expect(folio.total_refunded).toBeCloseTo(ord.totalAmount, 2);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('2 & 4. refund.failed webhook fails pending refund safely without balance loss & duplicate refund webhooks never double-decrement', async () => {
    const db = await getDb();
    const ord = await createPaidOrder('PSK-P6A6-WHR-2');

    // Step 1: API initiates online refund where Paystack responds 'pending'
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.paystack.co/refund') {
        return new Response(
          JSON.stringify({ status: true, data: { id: 'RFD-PEND-6A6-77', status: 'pending' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    try {
      const pendRes = await accountantFolioRefundPost(
        makeReq(
          `http://localhost/api/accountant/folios/${ord.folioId}/refund`,
          'POST',
          {
            amount: 4000,
            paymentMethod: 'paystack',
            originalReference: 'PSK-P6A6-WHR-2',
            reason: 'Pending refund test',
            clientTxId: 'tx-wh-fail-1',
          },
          ceoACookie
        ),
        { params: Promise.resolve({ id: ord.folioId }) }
      );
      expect(pendRes.status).toBe(202);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }

    // Step 2: Signed Paystack refund.failed webhook transitions pending refund -> failed with balance intact
    const failBody = JSON.stringify({
      event: 'refund.failed',
      data: {
        id: 'RFD-PEND-6A6-77',
        reference: 'PSK-P6A6-WHR-2',
        status: 'failed',
        amount: 400000,
        currency: 'NGN',
        metadata: { scope: 'business_customer', businessId: bizAId, folioId: ord.folioId, orderId: ord.orderId },
      },
    });
    const failReq = new NextRequest('http://localhost/api/webhooks/payments/paystack', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': signPaystack(failBody, paystackWebhookA),
      },
      body: failBody,
    });
    const failWhRes = await customerWebhookPost(failReq, { params: Promise.resolve({ provider: 'paystack' }) });
    expect(failWhRes.status).toBe(200);

    const payFailed = (await db
      .prepare(`SELECT status FROM payments WHERE folio_id = ? AND provider_ref = 'RFD-PEND-6A6-77'`)
      .get(ord.folioId)) as { status: string };
    expect(payFailed.status).toBe('failed');

    const folioIntact = (await db
      .prepare(`SELECT total_paid, total_refunded FROM customer_folios WHERE id = ?`)
      .get(ord.folioId)) as { total_paid: number; total_refunded: number };
    expect(folioIntact.total_refunded).toBe(0);
    expect(folioIntact.total_paid).toBeCloseTo(ord.totalAmount, 2);

    // Step 3: Duplicate refund.processed webhooks settle at most once
    const procBody = JSON.stringify({
      event: 'refund.processed',
      data: {
        id: 'RFD-PROC-6A6-88',
        reference: 'PSK-P6A6-WHR-2',
        status: 'refunded',
        amount: 500000,
        currency: 'NGN',
        metadata: { scope: 'business_customer', businessId: bizAId, folioId: ord.folioId, orderId: ord.orderId },
      },
    });
    const sendProcWh = () =>
      customerWebhookPost(
        new NextRequest('http://localhost/api/webhooks/payments/paystack', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-paystack-signature': signPaystack(procBody, paystackWebhookA),
          },
          body: procBody,
        }),
        { params: Promise.resolve({ provider: 'paystack' }) }
      );
    const w1 = await sendProcWh();
    const w2 = await sendProcWh();
    expect(w1.status).toBe(200);
    expect(w2.status).toBe(200);
    expect((await w2.json()).deduplicated).toBe(true);

    const folioAfterWh = (await db
      .prepare(`SELECT total_refunded FROM customer_folios WHERE id = ?`)
      .get(ord.folioId)) as { total_refunded: number };
    expect(folioAfterWh.total_refunded).toBe(5000);

    // Cross-scope payment ownership checks remain enforced on both webhooks
    const gnvScopeOnCust = await customerWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'charge.success', data: { reference: 'SUB-X', metadata: { scope: 'gnv_subscription' } } }),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(gnvScopeOnCust.status).toBe(400);

    const custScopeOnSub = await subWebhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'charge.success', data: { reference: 'ORD-X', metadata: { scope: 'business_customer' } } }),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(custScopeOnSub.status).toBe(400);
  });

  it('3. Realtime token endpoint enforces rider-only, branch-only & company-wide topic boundaries and degrades gracefully when unconfigured', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example-6a6.supabase.co');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key-6a6');

    // Rider receives ONLY their own rider topic even if ?departmentId is tampered
    const rdrRes = await realtimeTokenGet(
      makeReq(`http://localhost/api/realtime/token?departmentId=${deptA1Id}`, 'GET', undefined, riderA1Cookie)
    );
    expect(rdrRes.status).toBe(200);
    const rdrJson = await rdrRes.json();
    expect(rdrJson.topics).toEqual([getRealtimeTopicForRider(riderId)]);
    expect(rdrJson.topics).not.toContain(getRealtimeTopicForBusiness(bizAId));
    expect(rdrJson.topics).not.toContain(getRealtimeTopicForDepartment(bizAId, deptA1Id));

    // Branch 1 Manager receives Branch A1 topic ONLY, never business-wide topic, and blocks Branch 2 or Business B departments
    const bmOwnRes = await realtimeTokenGet(
      makeReq(`http://localhost/api/realtime/token?departmentId=${deptA1Id}`, 'GET', undefined, branch1ManagerCookie)
    );
    expect(bmOwnRes.status).toBe(200);
    const bmOwnJson = await bmOwnRes.json();
    expect(bmOwnJson.topics).toContain(getRealtimeTopicForBranch(bizAId, branchA1Id));
    expect(bmOwnJson.topics).toContain(getRealtimeTopicForDepartment(bizAId, deptA1Id));
    expect(bmOwnJson.topics).not.toContain(getRealtimeTopicForBusiness(bizAId));

    expect(
      (
        await realtimeTokenGet(
          makeReq(`http://localhost/api/realtime/token?departmentId=${deptA2Id}`, 'GET', undefined, branch1ManagerCookie)
        )
      ).status
    ).toBe(403);
    expect(
      (
        await realtimeTokenGet(
          makeReq(`http://localhost/api/realtime/token?departmentId=${deptBId}`, 'GET', undefined, branch1ManagerCookie)
        )
      ).status
    ).toBe(403);

    // Company-wide Manager receives business-wide topic (for Biz A, never Biz B), while stripped Manager does NOT receive business-wide topic
    const cmRes = await (
      await realtimeTokenGet(makeReq('http://localhost/api/realtime/token', 'GET', undefined, companyManagerCookie))
    ).json();
    expect(cmRes.topics).toContain(getRealtimeTopicForBusiness(bizAId));
    expect(cmRes.topics).not.toContain(getRealtimeTopicForBusiness(bizBId));

    const smRes = await (
      await realtimeTokenGet(makeReq('http://localhost/api/realtime/token', 'GET', undefined, strippedManagerCookie))
    ).json();
    expect(smRes.topics).not.toContain(getRealtimeTopicForBusiness(bizAId));

    // Missing Realtime configuration -> safe fallback payload ({ enabled: false, topics: [] })
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', '');
    const offRes = await (
      await realtimeTokenGet(makeReq('http://localhost/api/realtime/token', 'GET', undefined, companyManagerCookie))
    ).json();
    expect(offRes).toEqual({ enabled: false, topics: [] });
  });
});
