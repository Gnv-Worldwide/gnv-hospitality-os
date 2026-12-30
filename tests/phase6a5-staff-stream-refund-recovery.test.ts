import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase6a5-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'phase6a5-test-strong-auth-secret-32chars';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { encryptSecret } from '@/lib/auth/crypto';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { emitBusinessEvent } from '@/lib/events/bus';
import {
  isRefundLockStale,
  recoverSingleStaleRefundOperation,
  recoverStaleRefundOperations,
} from '@/lib/domain/refund-recovery';
import { POST as businessesRegisterPost } from '@/app/api/businesses/register/route';
import { POST as customerRegisterPost } from '@/app/api/auth/register/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as accountantFolioRefundPost } from '@/app/api/accountant/folios/[id]/refund/route';
import { GET as staffOrdersStreamGet } from '@/app/api/staff/orders/stream/route';
import { GET as realtimeTokenGet } from '@/app/api/realtime/token/route';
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

async function readStreamWithTrigger(res: Response, trigger: () => void, waitMs = 140): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let output = '';
  let reading = true;
  const loop = (async () => {
    while (reading) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) output += decoder.decode(value, { stream: true });
    }
  })();
  await new Promise((r) => setTimeout(r, 25));
  trigger();
  await new Promise((r) => setTimeout(r, waitMs));
  reading = false;
  await reader.cancel().catch(() => {});
  await loop.catch(() => {});
  return output;
}

describe('Phase 6A.5: Staff Stream Authorization, Stale Refund Lock Recovery & Realtime Fallback', () => {
  let bizAId = '';
  let branchA1Id = '';
  let branchA2Id = '';
  let deptA1KitchenId = '';
  let deptA1BarId = '';
  let deptA2BarId = '';
  let prodA1Id = '';

  let bizBId = '';
  let branchBId = '';
  let deptBId = '';

  let ceoACookie = '';
  let branch1ManagerCookie = '';
  let kitchenA1Cookie = '';
  let riderA1Cookie = '';
  let customerCookie = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const regA = await (
      await businessesRegisterPost(
        makeReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Sapphire Palms Hotel',
          category: 'Restaurants',
          address: '44 Bourdillon Road',
          city: 'Lagos',
          state: 'Lagos',
          ownerName: 'Dapo Sapphire',
          ownerEmail: 'ceo@sapphirepalms.test',
          ownerPhone: '+2348041115501',
          ownerPassword: 'SapphirePassword6A5!',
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
          businessName: 'Kano Heritage Grill',
          category: 'Restaurants',
          address: '12 Ahmadu Bello',
          city: 'Kano',
          state: 'Kano',
          ownerName: 'Bello Kano',
          ownerEmail: 'ceo@kanoheritage.test',
          ownerPhone: '+2348041115502',
          ownerPassword: 'KanoPassword6A5!',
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
         VALUES (?, ?, 'paystack', 'pk_live_p6a5_sapphire', ?, 'whsec_p6a5', 1, 'live', 'verified')`
      )
      .run(newId('ppc'), bizAId, encryptSecret('sk_live_p6a5_sapphire_998877'));

    branchA2Id = newId('br');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, is_primary, is_active)
         VALUES (?, ?, 'Lekki Phase 1', 'LK1', '22 Admiralty Way', 'Lagos', 'Lagos', 'Nigeria', 0, 1)`
      )
      .run(branchA2Id, bizAId);

    const a1Depts = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ? AND branch_id = ?`)
      .all(bizAId, branchA1Id)) as Array<{ id: string; type: string }>;
    deptA1KitchenId = a1Depts.find((d) => d.type === 'kitchen')!.id;
    deptA1BarId = a1Depts.find((d) => d.type === 'bar')?.id || '';
    if (!deptA1BarId || deptA1BarId === deptA1KitchenId) {
      deptA1BarId = newId('dpt');
      await db
        .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Pool Bar', 'bar')`)
        .run(deptA1BarId, bizAId, branchA1Id);
    }

    deptA2BarId = newId('dpt');
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Lekki Lounge', 'bar')`)
      .run(deptA2BarId, bizAId, branchA2Id);

    deptBId = ((await db.prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`).get(bizBId)) as { id: string }).id;

    prodA1Id = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Sapphire Lobster Grill', 'SLG-1', 'prepared_food', 'plate', 4000, 10000, 100, 100, 1)`
      )
      .run(prodA1Id, bizAId, branchA1Id, deptA1KitchenId);

    const ceoRow = (await db
      .prepare(`SELECT user_id FROM employees WHERE business_id = ? AND role = 'ceo' LIMIT 1`)
      .get(bizAId)) as { user_id: string };
    ceoACookie = `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: ceoRow.user_id, businessId: bizAId, branchId: branchA1Id, deviceInfo: 't' })).signedCookie}`;

    const mkStaff = async (email: string, name: string, role: keyof typeof ROLE_DEFAULT_PERMISSIONS, deptId: string | null) => {
      const uid = newId('usr');
      await db
        .prepare(`INSERT INTO users (id, email, full_name, password_hash, portal_type, email_verified) VALUES (?, ?, ?, 'h', 'staff', 1)`)
        .run(uid, email, name);
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, employee_code, role, permissions_json, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        )
        .run(
          newId('emp'),
          uid,
          bizAId,
          branchA1Id,
          deptId,
          `E-${uid.slice(-5)}`,
          role,
          JSON.stringify(ROLE_DEFAULT_PERMISSIONS[role])
        );
      return `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: uid, businessId: bizAId, branchId: branchA1Id, deviceInfo: 't' })).signedCookie}`;
    };

    branch1ManagerCookie = await mkStaff('bm1@sapphire.test', 'Branch 1 Manager', 'branch_manager', null);
    kitchenA1Cookie = await mkStaff('kitchen@sapphire.test', 'Kitchen Chef', 'kitchen', deptA1KitchenId);
    riderA1Cookie = await mkStaff('rider@sapphire.test', 'Own Rider', 'rider', null);

    const cust = await (
      await customerRegisterPost(
        makeReq('http://localhost/api/auth/register', 'POST', {
          fullName: 'Tolu Guest',
          email: 'tolu.p6a5@test.com',
          phone: '+2348092223334',
          password: 'CustomerPass6A5!',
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
          JSON.stringify({ status: true, data: { authorization_url: 'https://checkout.paystack.com/z', reference: refCode } }),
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

  it('1-5. Staff orders SSE enforces business, branch, permission & department isolation per connection and per event', async () => {
    const db = await getDb();

    // Staff lacking order/department permissions (rider) -> 403
    expect(
      (await staffOrdersStreamGet(makeReq('http://localhost/api/staff/orders/stream', 'GET', undefined, riderA1Cookie))).status
    ).toBe(403);

    // Kitchen staff requesting Bar department -> 403 + cross_department_attempt alert
    const crossDeptRes = await staffOrdersStreamGet(
      makeReq(`http://localhost/api/staff/orders/stream?departmentId=${deptA1BarId}`, 'GET', undefined, kitchenA1Cookie)
    );
    expect(crossDeptRes.status).toBe(403);

    // Branch 1 Manager requesting Branch 2 stream or Branch 2 department -> 403
    expect(
      (await staffOrdersStreamGet(makeReq(`http://localhost/api/staff/orders/stream?branchId=${branchA2Id}`, 'GET', undefined, branch1ManagerCookie))).status
    ).toBe(403);
    expect(
      (await staffOrdersStreamGet(makeReq(`http://localhost/api/staff/orders/stream?departmentId=${deptA2BarId}`, 'GET', undefined, branch1ManagerCookie))).status
    ).toBe(403);

    // Cross-business departmentId -> 403 + cross_tenant_attempt alert
    expect(
      (await staffOrdersStreamGet(makeReq(`http://localhost/api/staff/orders/stream?departmentId=${deptBId}`, 'GET', undefined, ceoACookie))).status
    ).toBe(403);
    const alerts = (await db
      .prepare(`SELECT alert_type FROM loss_prevention_alerts WHERE business_id = ?`)
      .all(bizAId)) as Array<{ alert_type: string }>;
    const alertTypes = new Set(alerts.map((a) => a.alert_type));
    expect(alertTypes.has('cross_department_attempt')).toBe(true);
    expect(alertTypes.has('cross_tenant_attempt')).toBe(true);

    // Kitchen staff connecting unfiltered automatically scopes to Kitchen Dept in Branch A1 and filters out Biz B, Branch A2, Bar, and untagged events
    const kitStreamRes = await staffOrdersStreamGet(
      makeReq('http://localhost/api/staff/orders/stream', 'GET', undefined, kitchenA1Cookie)
    );
    expect(kitStreamRes.status).toBe(200);
    expect(kitStreamRes.headers.get('cache-control')).toContain('no-store');
    expect(kitStreamRes.headers.get('x-accel-buffering')).toBe('no');

    const kitStreamOut = await readStreamWithTrigger(kitStreamRes, () => {
      emitBusinessEvent({
        type: 'order_status',
        businessId: bizBId,
        branchId: branchBId,
        departmentId: deptBId,
        reference: 'STF-BIZ-B-SECRET',
        summary: 'Cross-business event',
        timestamp: new Date().toISOString(),
      });
      emitBusinessEvent({
        type: 'order_status',
        businessId: bizAId,
        branchId: branchA2Id,
        departmentId: deptA2BarId,
        reference: 'STF-BRANCH-2-SECRET',
        summary: 'Other branch event',
        timestamp: new Date().toISOString(),
      });
      emitBusinessEvent({
        type: 'order_status',
        businessId: bizAId,
        branchId: branchA1Id,
        departmentId: deptA1BarId,
        reference: 'STF-BAR-DEPT-SECRET',
        summary: 'Other department event',
        timestamp: new Date().toISOString(),
      });
      emitBusinessEvent({
        type: 'payment',
        businessId: bizAId,
        branchId: branchA1Id,
        reference: 'STF-UNTAGGED-PAYMENT',
        summary: 'Untagged folio payment',
        timestamp: new Date().toISOString(),
      });
      emitBusinessEvent({
        type: 'order_status',
        businessId: bizAId,
        branchId: branchA1Id,
        departmentId: deptA1KitchenId,
        reference: 'STF-KITCHEN-ALLOWED',
        summary: 'New kitchen order',
        timestamp: new Date().toISOString(),
      });
    });

    expect(kitStreamOut).toContain('event: connected');
    expect(kitStreamOut).not.toContain('STF-BIZ-B-SECRET');
    expect(kitStreamOut).not.toContain('STF-BRANCH-2-SECRET');
    expect(kitStreamOut).not.toContain('STF-BAR-DEPT-SECRET');
    expect(kitStreamOut).not.toContain('STF-UNTAGGED-PAYMENT');
    expect(kitStreamOut).toContain('STF-KITCHEN-ALLOWED');
  });

  it('6 & 7. Stale refund lock detection identifies >10m locks and Paystack-confirmed recovery settles once without double-POST or double-decrement', async () => {
    const db = await getDb();
    const ord = await createPaidOrder('PSK-P6A5-STALE-1');

    // Non-stale (2 minutes ago) lock is NOT stale and blocks concurrent attempt
    const twoMinAgoIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    expect(isRefundLockStale('processing', { processingStartedAt: twoMinAgoIso }, twoMinAgoIso)).toBe(false);

    // 15 minutes ago SQLite timestamp format without processingStartedAt -> detected as stale
    const staleSqliteTs = new Date(Date.now() - 15 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    expect(isRefundLockStale('processing', {}, staleSqliteTs)).toBe(true);

    const staleOpKey = `rfd:${ord.folioId}:stale-crash-1`;
    const syncId = newId('syn');
    await db
      .prepare(
        `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, status, response_json, created_at)
         VALUES (?, ?, ?, 'folio_refund', ?, 'processing', ?, ?)`
      )
      .run(
        syncId,
        bizAId,
        staleOpKey,
        ord.folioId,
        JSON.stringify({
          operationKey: staleOpKey,
          clientTxId: 'stale-crash-1',
          folioId: ord.folioId,
          paymentMethod: 'paystack',
          amount: ord.totalAmount,
          reason: 'Crashed worker refund',
          origRef: 'PSK-P6A5-STALE-1',
          processingStartedAt: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
        }),
        staleSqliteTs
      );

    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    process.env.CRON_SECRET = 'p6a5-cron-secret-key';
    let postCalls = 0;
    let getCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.paystack.co/refund') {
        postCalls += 1;
        return new Response(JSON.stringify({ status: true }), { status: 200 });
      }
      if (url.startsWith('https://api.paystack.co/refund?transaction=PSK-P6A5-STALE-1')) {
        getCalls += 1;
        return new Response(
          JSON.stringify({ status: true, data: [{ id: 'RFD-REC-101', status: 'processed', amount: 1125000 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    try {
      // Run scheduled closing cron recovery sweep
      const cronRes = await cronClosingGet(
        makeReq('http://localhost/api/cron/closing', 'GET', undefined, undefined, {
          authorization: 'Bearer p6a5-cron-secret-key',
        })
      );
      expect(cronRes.status).toBe(200);
      const cronJson = await cronRes.json();
      expect(cronJson.refundRecovery.recoveredCompleted).toBeGreaterThanOrEqual(1);
      expect(postCalls).toBe(0); // Never sent a duplicate POST /refund!
      expect(getCalls).toBe(1);

      const folioAfter = (await db
        .prepare(`SELECT total_paid, total_refunded FROM customer_folios WHERE id = ?`)
        .get(ord.folioId)) as { total_paid: number; total_refunded: number };
      expect(folioAfter.total_paid).toBe(0);
      expect(folioAfter.total_refunded).toBeCloseTo(ord.totalAmount, 2);

      // Idempotent retry on /refund route returns 200 deduplicated cleanly without touching Paystack or balance
      const retryRes = await accountantFolioRefundPost(
        makeReq(
          `http://localhost/api/accountant/folios/${ord.folioId}/refund`,
          'POST',
          {
            amount: ord.totalAmount,
            paymentMethod: 'paystack',
            originalReference: 'PSK-P6A5-STALE-1',
            reason: 'Crashed worker refund',
            clientTxId: 'stale-crash-1',
          },
          ceoACookie
        ),
        { params: Promise.resolve({ id: ord.folioId }) }
      );
      expect(retryRes.status).toBe(200);
      expect((await retryRes.json()).deduplicated).toBe(true);
      expect(postCalls).toBe(0);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('8-11. Stale recovery preserves pending/unknown Paystack states, serializes concurrent workers & never double-decrements pre-settled refunds', async () => {
    const db = await getDb();

    // Case A: Provider reports 'pending' on stale lock -> transitions to pending_reconciliation + pending payment, balance stays intact
    const ordPending = await createPaidOrder('PSK-P6A5-PEND-2');
    const syncPendId = newId('syn');
    const pendOpKey = `rfd:${ordPending.folioId}:stale-pend`;
    await db
      .prepare(
        `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, status, response_json)
         VALUES (?, ?, ?, 'folio_refund', ?, 'processing', ?)`
      )
      .run(
        syncPendId,
        bizAId,
        pendOpKey,
        ordPending.folioId,
        JSON.stringify({
          operationKey: pendOpKey,
          folioId: ordPending.folioId,
          paymentMethod: 'paystack',
          amount: 5000,
          reason: 'Stale pending check',
          origRef: 'PSK-P6A5-PEND-2',
          processingStartedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
        })
      );

    // Case B: Unknown/timeout provider status -> preserved safely as pending_reconciliation (NEVER assumed failed)
    const ordUncertain = await createPaidOrder('PSK-P6A5-UNK-3');
    const syncUnkId = newId('syn');
    const unkOpKey = `rfd:${ordUncertain.folioId}:stale-unk`;
    await db
      .prepare(
        `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, status, response_json)
         VALUES (?, ?, ?, 'folio_refund', ?, 'processing', ?)`
      )
      .run(
        syncUnkId,
        bizAId,
        unkOpKey,
        ordUncertain.folioId,
        JSON.stringify({
          operationKey: unkOpKey,
          folioId: ordUncertain.folioId,
          paymentMethod: 'paystack',
          amount: 6000,
          reason: 'Stale timeout check',
          origRef: 'PSK-P6A5-UNK-3',
          processingStartedAt: new Date(Date.now() - 14 * 60 * 1000).toISOString(),
        })
      );

    // Case C: Concurrent recovery race on stale lock
    const ordConc = await createPaidOrder('PSK-P6A5-RACE-4');
    const syncRaceId = newId('syn');
    const raceOpKey = `rfd:${ordConc.folioId}:stale-race`;
    await db
      .prepare(
        `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, status, response_json)
         VALUES (?, ?, ?, 'folio_refund', ?, 'processing', ?)`
      )
      .run(
        syncRaceId,
        bizAId,
        raceOpKey,
        ordConc.folioId,
        JSON.stringify({
          operationKey: raceOpKey,
          folioId: ordConc.folioId,
          paymentMethod: 'paystack',
          amount: 4000,
          reason: 'Concurrent recovery race',
          origRef: 'PSK-P6A5-RACE-4',
          processingStartedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        })
      );

    // Case D: Refund payment ALREADY inserted with status = 'completed' before worker crashed updating sync_receipts -> NO double decrement
    const ordPre = await createPaidOrder('PSK-P6A5-PRE-5');
    await accountantFolioRefundPost(
      makeReq(
        `http://localhost/api/accountant/folios/${ordPre.folioId}/refund`,
        'POST',
        { amount: 3000, paymentMethod: 'cash', reason: 'Pre-completed crash simulation', clientTxId: 'pre-done-crash' },
        ceoACookie
      ),
      { params: Promise.resolve({ id: ordPre.folioId }) }
    );
    await db
      .prepare(
        `UPDATE sync_receipts SET status = 'processing', response_json = ?
         WHERE business_id = ? AND client_tx_id = ?`
      )
      .run(
        JSON.stringify({
          operationKey: `rfd:${ordPre.folioId}:pre-done-crash`,
          folioId: ordPre.folioId,
          paymentMethod: 'paystack',
          amount: 3000,
          reason: 'Pre-completed crash simulation',
          origRef: 'PSK-P6A5-PRE-5',
          processingStartedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        }),
        bizAId,
        `rfd:${ordPre.folioId}:pre-done-crash`
      );

    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('PSK-P6A5-PEND-2')) {
        return new Response(
          JSON.stringify({ status: true, data: [{ id: 'RFD-PEND-2', status: 'pending', amount: 500000 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('PSK-P6A5-UNK-3')) {
        throw new Error('Paystack network timeout');
      }
      if (url.includes('PSK-P6A5-RACE-4')) {
        await new Promise((r) => setTimeout(r, 40));
        return new Response(
          JSON.stringify({ status: true, data: [{ id: 'RFD-RACE-4', status: 'processed', amount: 400000 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    try {
      const outPend = await recoverSingleStaleRefundOperation(db, { businessId: bizAId, syncId: syncPendId });
      expect(outPend).toBe('preserved_pending');
      const pendRow = (await db.prepare(`SELECT status FROM sync_receipts WHERE id = ?`).get(syncPendId)) as {
        status: string;
      };
      expect(pendRow.status).toBe('pending_reconciliation');
      const folioPend = (await db
        .prepare(`SELECT total_paid, total_refunded FROM customer_folios WHERE id = ?`)
        .get(ordPending.folioId)) as { total_paid: number; total_refunded: number };
      expect(folioPend.total_refunded).toBe(0);
      expect(folioPend.total_paid).toBeCloseTo(ordPending.totalAmount, 2);

      // Unknown provider status preserves pending_reconciliation & does NOT increment refunds or treat as failed
      const outUnk = await recoverSingleStaleRefundOperation(db, { businessId: bizAId, syncId: syncUnkId });
      expect(outUnk).toBe('preserved_pending');
      const unkRow = (await db.prepare(`SELECT status FROM sync_receipts WHERE id = ?`).get(syncUnkId)) as {
        status: string;
      };
      expect(unkRow.status).toBe('pending_reconciliation');

      // Concurrent recovery workers: strictly one claims & settles, the other is skipped_contended
      const [recA, recB] = await Promise.all([
        recoverSingleStaleRefundOperation(db, { businessId: bizAId, syncId: syncRaceId }),
        recoverSingleStaleRefundOperation(db, { businessId: bizAId, syncId: syncRaceId }),
      ]);
      expect([recA, recB].sort()).toEqual(['recovered_completed', 'skipped_contended']);
      const raceFolio = (await db
        .prepare(`SELECT total_refunded FROM customer_folios WHERE id = ?`)
        .get(ordConc.folioId)) as { total_refunded: number };
      expect(raceFolio.total_refunded).toBe(4000);

      // Pre-completed refund recovers sync state to committed WITHOUT decrementing a second time
      const sweepPre = await recoverStaleRefundOperations(db, { businessId: bizAId });
      expect(sweepPre.recoveredCompleted).toBeGreaterThanOrEqual(1);
      const preFolio = (await db
        .prepare(`SELECT total_refunded FROM customer_folios WHERE id = ?`)
        .get(ordPre.folioId)) as { total_refunded: number };
      expect(preFolio.total_refunded).toBe(3000);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('12. Missing Supabase Realtime env vars degrade cleanly without breaking token API, broadcasts or DB writes', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', '');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');

    const tokRes = await realtimeTokenGet(
      makeReq('http://localhost/api/realtime/token', 'GET', undefined, branch1ManagerCookie)
    );
    expect(tokRes.status).toBe(200);
    const tokJson = await tokRes.json();
    expect(tokJson.enabled).toBe(false);
    expect(tokJson.topics).toEqual([]);

    // Emitting business events & creating/paying orders still succeed cleanly when Realtime env is missing
    expect(() =>
      emitBusinessEvent({
        type: 'payment',
        businessId: bizAId,
        branchId: branchA1Id,
        reference: 'NO-RT-ENV',
        summary: 'Safe fallback',
        timestamp: new Date().toISOString(),
      })
    ).not.toThrow();

    const ord = await createPaidOrder('PSK-P6A5-NORT-6');
    expect(ord.orderId).toBeTruthy();
  });
});
