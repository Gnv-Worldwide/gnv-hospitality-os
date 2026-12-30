import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase6a4-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'phase6a4-test-strong-auth-secret-32chars';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { encryptSecret } from '@/lib/auth/crypto';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import {
  emitBusinessEvent,
  getRealtimeTopicForBranch,
  getRealtimeTopicForBusiness,
} from '@/lib/events/bus';
import { POST as businessesRegisterPost } from '@/app/api/businesses/register/route';
import { POST as customerRegisterPost } from '@/app/api/auth/register/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as customerBankTransferPost } from '@/app/api/customer/payments/bank-transfer/route';
import { POST as accountantTransfersReviewPost } from '@/app/api/accountant/transfers/review/route';
import { POST as accountantFolioRefundPost } from '@/app/api/accountant/folios/[id]/refund/route';
import { GET as accountantStreamGet } from '@/app/api/accountant/stream/route';
import { GET as realtimeTokenGet } from '@/app/api/realtime/token/route';

function makeReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = {};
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

describe('Phase 6A.4: Refund Idempotency, Bank Transfer Hardening & Multi-Instance Realtime Security', () => {
  let bizAId = '';
  let branchA1Id = '';
  let branchA2Id = '';
  let deptA1Id = '';
  let deptA2Id = '';
  let prodA1Id = '';
  let bankA1Id = '';
  let bankA2Id = '';

  let bizBId = '';
  let branchBId = '';
  let bankBId = '';

  let ceoACookie = '';
  let centralAccountantCookie = '';
  let branch1ManagerCookie = '';
  let customerCookie = '';

  const paystackSecretA = 'sk_live_p6a4_alpha_merchant_112233';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const regA = await (
      await businessesRegisterPost(
        makeReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Oasis Grand Suites',
          category: 'Restaurants',
          address: '15 Admiralty Way',
          city: 'Lagos',
          state: 'Lagos',
          ownerName: 'Kunle Oasis',
          ownerEmail: 'ceo@oasisgrand.test',
          ownerPhone: '+2348031114401',
          ownerPassword: 'OasisPassword6A4!',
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
          businessName: 'Savanna Flame Bistro',
          category: 'Restaurants',
          address: '78 Wuse Zone 4',
          city: 'Abuja',
          state: 'FCT',
          ownerName: 'Halima Savanna',
          ownerEmail: 'ceo@savannaflame.test',
          ownerPhone: '+2348031114402',
          ownerPassword: 'SavannaPassword6A4!',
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
         VALUES (?, ?, 'paystack', 'pk_live_p6a4_alpha', ?, 'whsec_p6a4_alpha', 1, 'live', 'verified')`
      )
      .run(newId('ppc'), bizAId, encryptSecret(paystackSecretA));

    branchA2Id = newId('br');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, is_primary, is_active)
         VALUES (?, ?, 'Ikeja GRA', 'IKG', '9 Oba Akinjobi', 'Lagos', 'Lagos', 'Nigeria', 0, 1)`
      )
      .run(branchA2Id, bizAId);

    deptA1Id = (
      (await db.prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? LIMIT 1`).get(bizAId, branchA1Id)) as {
        id: string;
      }
    ).id;
    deptA2Id = newId('dpt');
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Ikeja Kitchen', 'kitchen')`)
      .run(deptA2Id, bizAId, branchA2Id);

    bankA1Id = newId('bba');
    bankA2Id = newId('bba');
    bankBId = newId('bba');
    await db
      .prepare(
        `INSERT INTO business_bank_accounts (id, business_id, branch_id, bank_name, account_name, account_number, purpose, is_default, is_active)
         VALUES (?, ?, ?, 'GTBank Lekki', 'Oasis Lekki', '0111222333', 'main', 1, 1)`
      )
      .run(bankA1Id, bizAId, branchA1Id);
    await db
      .prepare(
        `INSERT INTO business_bank_accounts (id, business_id, branch_id, bank_name, account_name, account_number, purpose, is_default, is_active)
         VALUES (?, ?, ?, 'Zenith Ikeja', 'Oasis Ikeja', '0222333444', 'main', 0, 1)`
      )
      .run(bankA2Id, bizAId, branchA2Id);
    await db
      .prepare(
        `INSERT INTO business_bank_accounts (id, business_id, branch_id, bank_name, account_name, account_number, purpose, is_default, is_active)
         VALUES (?, ?, ?, 'Access Abuja', 'Savanna Bistro', '0333444555', 'main', 1, 1)`
      )
      .run(bankBId, bizBId, branchBId);

    prodA1Id = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Suya Wagyu Skewers', 'SWS-1', 'prepared_food', 'plate', 4000, 10000, 100, 100, 1)`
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
      return `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: uid, businessId: bizAId, branchId: branchA1Id, deviceInfo: 't' })).signedCookie}`;
    };

    centralAccountantCookie = await mkStaff('acc@oasis.test', 'Ugo Central Accountant', 'accountant', [
      ...ROLE_DEFAULT_PERMISSIONS.accountant,
      PERMISSIONS.POS_REFUND_ISSUE,
    ]);
    branch1ManagerCookie = await mkStaff('bm1@oasis.test', 'Lekki Branch Manager', 'branch_manager', ROLE_DEFAULT_PERMISSIONS.branch_manager);

    const cust = await (
      await customerRegisterPost(
        makeReq('http://localhost/api/auth/register', 'POST', {
          fullName: 'Bola Guest',
          email: 'bola.p6a4@test.com',
          phone: '+2348091112223',
          password: 'CustomerPass6A4!',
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

  async function createPaidOnlineOrder(refCode: string) {
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://api.paystack.co/transaction/initialize')) {
        return new Response(
          JSON.stringify({ status: true, data: { authorization_url: 'https://checkout.paystack.com/x', reference: refCode } }),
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
    }
  }

  it('1. Simultaneous duplicate refund requests execute Paystack /refund strictly once & block concurrent duplicates (409)', async () => {
    const db = await getDb();
    const ord = await createPaidOnlineOrder('PSK-P6A4-CONC-1');

    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    let paystackPostCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.paystack.co/refund') {
        paystackPostCalls += 1;
        await new Promise((r) => setTimeout(r, 80));
        return new Response(
          JSON.stringify({ status: true, data: { id: 'RFD-CONC-881', status: 'processed' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    try {
      const reqPayload = {
        amount: 5000,
        paymentMethod: 'paystack',
        originalReference: 'PSK-P6A4-CONC-1',
        reason: 'Simultaneous click test',
        clientTxId: 'tx-conc-rfd-1',
      };
      const [r1, r2] = await Promise.all([
        accountantFolioRefundPost(
          makeReq(`http://localhost/api/accountant/folios/${ord.folioId}/refund`, 'POST', reqPayload, ceoACookie),
          { params: Promise.resolve({ id: ord.folioId }) }
        ),
        accountantFolioRefundPost(
          makeReq(`http://localhost/api/accountant/folios/${ord.folioId}/refund`, 'POST', reqPayload, ceoACookie),
          { params: Promise.resolve({ id: ord.folioId }) }
        ),
      ]);

      const statuses = [r1.status, r2.status].sort();
      expect(statuses).toEqual([201, 409]);
      expect(paystackPostCalls).toBe(1);

      const folioAfter = (await db
        .prepare(`SELECT total_paid, total_refunded FROM customer_folios WHERE id = ?`)
        .get(ord.folioId)) as { total_paid: number; total_refunded: number };
      expect(folioAfter.total_refunded).toBe(5000);
      expect(folioAfter.total_paid).toBeCloseTo(ord.totalAmount - 5000, 2);

      // Idempotent sequential retry returns 200 deduplicated without invoking Paystack again
      const r3 = await accountantFolioRefundPost(
        makeReq(`http://localhost/api/accountant/folios/${ord.folioId}/refund`, 'POST', reqPayload, ceoACookie),
        { params: Promise.resolve({ id: ord.folioId }) }
      );
      expect(r3.status).toBe(200);
      expect((await r3.json()).deduplicated).toBe(true);
      expect(paystackPostCalls).toBe(1);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('2 & 3. Refund timeout persists pending_reconciliation without decrementing balance; retry reconciles safely once provider confirms', async () => {
    const db = await getDb();
    const ord = await createPaidOnlineOrder('PSK-P6A4-TMO-2');

    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    let postRefundCalls = 0;
    let reconcileCalls = 0;
    let providerConfirmed = false;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.paystack.co/refund') {
        postRefundCalls += 1;
        throw new Error('Gateway socket timeout');
      }
      if (url.startsWith('https://api.paystack.co/refund?transaction=')) {
        reconcileCalls += 1;
        if (!providerConfirmed) {
          return new Response(
            JSON.stringify({ status: true, data: [{ id: 'RFD-TMO-555', status: 'pending', amount: 1125000 }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({ status: true, data: [{ id: 'RFD-TMO-555', status: 'processed', amount: 1125000 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false }), { status: 404 });
    });

    try {
      const payload = {
        amount: ord.totalAmount,
        paymentMethod: 'paystack',
        originalReference: 'PSK-P6A4-TMO-2',
        reason: 'Timeout recovery refund',
        clientTxId: 'tx-tmo-recover-1',
      };

      // Step 1: Initial POST times out -> HTTP 202 pending_reconciliation, balance NOT decremented
      const firstRes = await accountantFolioRefundPost(
        makeReq(`http://localhost/api/accountant/folios/${ord.folioId}/refund`, 'POST', payload, ceoACookie),
        { params: Promise.resolve({ id: ord.folioId }) }
      );
      expect(firstRes.status).toBe(202);
      const firstJson = await firstRes.json();
      expect(firstJson.status).toBe('pending_reconciliation');
      expect(firstJson.reconciliationRequired).toBe(true);
      expect(postRefundCalls).toBe(1);

      const folioDuringPending = (await db
        .prepare(`SELECT total_paid, total_refunded FROM customer_folios WHERE id = ?`)
        .get(ord.folioId)) as { total_paid: number; total_refunded: number };
      expect(folioDuringPending.total_paid).toBeCloseTo(ord.totalAmount, 2);
      expect(folioDuringPending.total_refunded).toBe(0);

      // Step 2: Retry while provider still reports 'pending' -> remains 202 without issuing second POST /refund
      const retryStillPending = await accountantFolioRefundPost(
        makeReq(`http://localhost/api/accountant/folios/${ord.folioId}/refund`, 'POST', payload, ceoACookie),
        { params: Promise.resolve({ id: ord.folioId }) }
      );
      expect(retryStillPending.status).toBe(202);
      expect(postRefundCalls).toBe(1);
      expect(reconcileCalls).toBe(1);

      // Step 3: Provider now confirms 'processed' -> retry reconciles & finalizes cleanly once
      providerConfirmed = true;
      const retryConfirmed = await accountantFolioRefundPost(
        makeReq(`http://localhost/api/accountant/folios/${ord.folioId}/refund`, 'POST', payload, ceoACookie),
        { params: Promise.resolve({ id: ord.folioId }) }
      );
      expect(retryConfirmed.status).toBe(201);
      const confJson = await retryConfirmed.json();
      expect(confJson.reconciled).toBe(true);
      expect(confJson.providerRef).toBe('RFD-TMO-555');
      expect(postRefundCalls).toBe(1);

      const folioFinal = (await db
        .prepare(`SELECT total_paid, total_refunded FROM customer_folios WHERE id = ?`)
        .get(ord.folioId)) as { total_paid: number; total_refunded: number };
      expect(folioFinal.total_paid).toBe(0);
      expect(folioFinal.total_refunded).toBeCloseTo(ord.totalAmount, 2);

      const ordAfter = (await db.prepare(`SELECT payment_status FROM orders WHERE id = ?`).get(ord.orderId)) as {
        payment_status: string;
      };
      expect(ordAfter.payment_status).toBe('refunded');

      // Step 4: Additional retry cannot decrement twice
      const retryAfterDone = await accountantFolioRefundPost(
        makeReq(`http://localhost/api/accountant/folios/${ord.folioId}/refund`, 'POST', payload, ceoACookie),
        { params: Promise.resolve({ id: ord.folioId }) }
      );
      expect(retryAfterDone.status).toBe(200);
      expect((await retryAfterDone.json()).deduplicated).toBe(true);
      const payRows = (await db
        .prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE folio_id = ? AND payment_type = 'refund'`)
        .get(ord.folioId)) as { cnt: number };
      expect(payRows.cnt).toBe(1);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });

  it('4-8. Customer bank transfer blocks cross-biz/cross-branch banks, excessive amounts, duplicates & self-settlement while logging suspicious attempts', async () => {
    const db = await getDb();

    const ord = await (
      await customerOrdersPost(
        makeReq(
          'http://localhost/api/customer/orders',
          'POST',
          {
            businessId: bizAId,
            branchId: branchA1Id,
            orderType: 'takeaway',
            paymentChoice: 'bank_transfer',
            items: [{ productId: prodA1Id, quantity: 1 }],
          },
          customerCookie
        )
      )
    ).json();

    // Cross-business bank account -> 403 + audit logged
    const crossBizBankRes = await customerBankTransferPost(
      makeReq(
        'http://localhost/api/customer/payments/bank-transfer',
        'POST',
        { orderId: ord.orderId, bankAccountId: bankBId, transferReference: 'NIP-XBIZ-1' },
        customerCookie
      )
    );
    expect(crossBizBankRes.status).toBe(403);

    // Cross-branch bank account (Branch A2 bank submitted for Branch A1 order) -> 403 + audit logged
    const crossBranchBankRes = await customerBankTransferPost(
      makeReq(
        'http://localhost/api/customer/payments/bank-transfer',
        'POST',
        { orderId: ord.orderId, bankAccountId: bankA2Id, transferReference: 'NIP-XBR-1' },
        customerCookie
      )
    );
    expect(crossBranchBankRes.status).toBe(403);

    // Excessive amount -> 400 + audit logged
    const excessiveAmtRes = await customerBankTransferPost(
      makeReq(
        'http://localhost/api/customer/payments/bank-transfer',
        'POST',
        {
          orderId: ord.orderId,
          bankAccountId: bankA1Id,
          amount: Number(ord.totalAmount) + 50000,
          transferReference: 'NIP-EXCESS-1',
        },
        customerCookie
      )
    );
    expect(excessiveAmtRes.status).toBe(400);

    // Spoofed self-settlement flags ignored -> remains unpaid/awaiting_verification
    const okSub = await customerBankTransferPost(
      makeReq(
        'http://localhost/api/customer/payments/bank-transfer',
        'POST',
        {
          orderId: ord.orderId,
          bankAccountId: bankA1Id,
          amount: ord.totalAmount,
          transferReference: 'NIP-VALID-6A4-99',
          status: 'verified_paid',
          autoApprove: true,
          markPaid: true,
        },
        customerCookie
      )
    );
    expect(okSub.status).toBe(201);
    const subJson = await okSub.json();
    expect(subJson.status).toBe('awaiting_verification');
    expect(subJson.paid).toBe(false);

    const ordUnsettled = (await db.prepare(`SELECT payment_status FROM orders WHERE id = ?`).get(ord.orderId)) as {
      payment_status: string;
    };
    expect(ordUnsettled.payment_status).toBe('unpaid');

    // Duplicate transfer submission (same reference or second pending on same order) -> 409
    const dupSub = await customerBankTransferPost(
      makeReq(
        'http://localhost/api/customer/payments/bank-transfer',
        'POST',
        { orderId: ord.orderId, bankAccountId: bankA1Id, transferReference: 'nip-valid-6a4-99' },
        customerCookie
      )
    );
    expect(dupSub.status).toBe(409);

    // Verify rejected suspicious attempts produced persistent audit logs
    const audits = (await db
      .prepare(`SELECT action FROM audit_logs WHERE business_id = ?`)
      .all(bizAId)) as Array<{ action: string }>;
    const auditActions = new Set(audits.map((a) => a.action));
    expect(auditActions.has('bank_transfer_cross_business_bank_rejected')).toBe(true);
    expect(auditActions.has('bank_transfer_cross_branch_bank_rejected')).toBe(true);
    expect(auditActions.has('bank_transfer_excessive_amount_rejected')).toBe(true);
    expect(auditActions.has('bank_transfer_duplicate_ref_rejected')).toBe(true);

    // Accountant workflow still verifies & settles the valid submission cleanly
    const reviewOk = await accountantTransfersReviewPost(
      makeReq(
        'http://localhost/api/accountant/transfers/review',
        'POST',
        { submissionId: subJson.submissionId, action: 'approve', reviewNotes: 'Confirmed' },
        centralAccountantCookie
      )
    );
    expect(reviewOk.status).toBe(200);
    expect((await reviewOk.json()).paid).toBe(true);
  });

  it('9 & 10. SSE stream enforces cross-tenant/branch isolation, clean reconnect without history leak & proper realtime topic scoping', async () => {
    // Emit a historical event BEFORE any SSE client connects
    emitBusinessEvent({
      type: 'payment',
      businessId: bizAId,
      branchId: branchA1Id,
      reference: 'HIST-OLD-EVT',
      amount: 1000,
      summary: 'Old pre-connect event',
      timestamp: new Date().toISOString(),
    });

    // Connect SSE as central accountant: must NOT receive old historical event or Biz B events
    const res1 = await accountantStreamGet(
      makeReq('http://localhost/api/accountant/stream', 'GET', undefined, centralAccountantCookie)
    );
    expect(res1.status).toBe(200);
    expect(res1.headers.get('cache-control')).toContain('no-store');
    expect(res1.headers.get('x-accel-buffering')).toBe('no');

    const firstOut = await readStreamWithTrigger(res1, () => {
      emitBusinessEvent({
        type: 'payment',
        businessId: bizBId,
        branchId: branchBId,
        reference: 'EVT-BIZ-B-ISOLATED',
        amount: 4200,
        summary: 'Cross-tenant leak test',
        timestamp: new Date().toISOString(),
      });
      emitBusinessEvent({
        type: 'payment',
        businessId: bizAId,
        branchId: branchA2Id,
        reference: 'EVT-A2-LIVE-1',
        amount: 8800,
        summary: 'Branch A2 payment',
        timestamp: new Date().toISOString(),
      });
    });
    expect(firstOut).toContain('event: connected');
    expect(firstOut).not.toContain('HIST-OLD-EVT');
    expect(firstOut).not.toContain('EVT-BIZ-B-ISOLATED');
    expect(firstOut).toContain('EVT-A2-LIVE-1');

    // Reconnect a fresh SSE client: does NOT replay EVT-A2-LIVE-1 from previous session
    const res2 = await accountantStreamGet(
      makeReq('http://localhost/api/accountant/stream', 'GET', undefined, centralAccountantCookie)
    );
    const secondOut = await readStreamWithTrigger(res2, () => {
      emitBusinessEvent({
        type: 'payment',
        businessId: bizAId,
        branchId: branchA1Id,
        reference: 'EVT-RECONNECT-NEW',
        amount: 3300,
        summary: 'Post-reconnect event',
        timestamp: new Date().toISOString(),
      });
    });
    expect(secondOut).not.toContain('EVT-A2-LIVE-1');
    expect(secondOut).toContain('EVT-RECONNECT-NEW');

    // Verify Supabase Realtime token endpoint scopes topics strictly to branch vs business
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example-project.supabase.co');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key-test');

    const bmTokenJson = await (
      await realtimeTokenGet(makeReq('http://localhost/api/realtime/token', 'GET', undefined, branch1ManagerCookie))
    ).json();
    expect(bmTokenJson.topics).toContain(getRealtimeTopicForBranch(bizAId, branchA1Id));
    expect(bmTokenJson.topics).not.toContain(getRealtimeTopicForBusiness(bizAId));

    const centralTokenJson = await (
      await realtimeTokenGet(makeReq('http://localhost/api/realtime/token', 'GET', undefined, centralAccountantCookie))
    ).json();
    expect(centralTokenJson.topics).toContain(getRealtimeTopicForBusiness(bizAId));
  });
});
