import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase6a7-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'phase6a7-test-strong-auth-secret-32chars';

import * as dbClient from '@/lib/db/client';
import { encryptSecret } from '@/lib/auth/crypto';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { createSubscriptionInvoice, initiateGnvSubscriptionGatewayPayment } from '@/lib/saas/subscriptions';
import { POST as businessesRegisterPost } from '@/app/api/businesses/register/route';
import { POST as customerRegisterPost } from '@/app/api/auth/register/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as managerPaySettingsPost } from '@/app/api/manager/payments/settings/route';
import { POST as syncBatchPost } from '@/app/api/sync/batch/route';
import { GET as staffCashierGet, POST as staffCashierPost } from '@/app/api/staff/cashier/route';
import { POST as customerWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';
import { POST as subWebhookPost } from '@/app/api/webhooks/subscription/[provider]/route';
import { GET as cronRefundRecoveryGet } from '@/app/api/cron/refund-recovery/route';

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

describe('Phase 6A.7: Tenant RLS Transactions, Bank Branch Validation & Cron Refund Recovery', () => {
  let bizAId = '';
  let branchA1Id = '';
  let branchA2Id = '';
  let inactiveBranchAId = '';
  let deptA1Id = '';
  let deptA2Id = '';
  let prodA1Id = '';

  let bizBId = '';
  let branchBId = '';
  let deptBId = '';

  let ceoACookie = '';
  let branch1MgrWithSettingsCookie = '';
  let deptA1CashierCookie = '';
  let customerCookie = '';

  const gnvSecret = 'sk_test_gnv_p6a7_platform_key_9999';
  const tenantSecretA = 'sk_live_p6a7_biz_a_secret_1234';
  const tenantWebhookA = 'whsec_p6a7_biz_a_webhook_1234';

  beforeAll(async () => {
    process.env.GNV_PAYSTACK_SECRET_KEY = gnvSecret;
    process.env.GNV_PAYSTACK_PUBLIC_KEY = 'pk_test_gnv_p6a7_platform_key_9999';
    process.env.GNV_PAYSTACK_WEBHOOK_SECRET = '';

    const db = await dbClient.getDb();
    await ensureGnvPlatformBaseline(db);

    const regA = await (
      await businessesRegisterPost(
        makeReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Heritage Suites Lagos',
          category: 'Restaurants',
          address: '5 Glover Road',
          city: 'Lagos',
          state: 'Lagos',
          ownerName: 'Chinedu Heritage',
          ownerEmail: 'ceo@heritagelagos.test',
          ownerPhone: '+2348061117701',
          ownerPassword: 'HeritagePassword6A7!',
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
          businessName: 'Pinnacle Steakhouse',
          category: 'Restaurants',
          address: '30 Garki',
          city: 'Abuja',
          state: 'FCT',
          ownerName: 'Victor Pinnacle',
          ownerEmail: 'ceo@pinnaclesteak.test',
          ownerPhone: '+2348061117702',
          ownerPassword: 'PinnaclePassword6A7!',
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
         VALUES (?, ?, 'paystack', 'pk_live_p6a7_a', ?, ?, 1, 'live', 'verified')`
      )
      .run(dbClient.newId('ppc'), bizAId, encryptSecret(tenantSecretA), encryptSecret(tenantWebhookA));

    branchA2Id = dbClient.newId('br');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, is_primary, is_active)
         VALUES (?, ?, 'VI Branch', 'VI2', '12 Kofo Abayomi', 'Lagos', 'Lagos', 'Nigeria', 0, 1)`
      )
      .run(branchA2Id, bizAId);

    inactiveBranchAId = dbClient.newId('br');
    await db
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, is_primary, is_active)
         VALUES (?, ?, 'Closed Annex', 'CLS', '1 Old Road', 'Lagos', 'Lagos', 'Nigeria', 0, 0)`
      )
      .run(inactiveBranchAId, bizAId);

    deptA1Id = (
      (await db.prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? LIMIT 1`).get(bizAId, branchA1Id)) as {
        id: string;
      }
    ).id;
    deptA2Id = dbClient.newId('dpt');
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'VI Kitchen', 'kitchen')`)
      .run(deptA2Id, bizAId, branchA2Id);

    deptBId = ((await db.prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`).get(bizBId)) as { id: string }).id;

    prodA1Id = dbClient.newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_available)
         VALUES (?, ?, ?, ?, 'Heritage Ribeye', 'HRE-1', 'prepared_food', 'plate', 5000, 10000, 100, 100, 1)`
      )
      .run(prodA1Id, bizAId, branchA1Id, deptA1Id);

    const ceoRow = (await db
      .prepare(`SELECT user_id FROM employees WHERE business_id = ? AND role = 'ceo' LIMIT 1`)
      .get(bizAId)) as { user_id: string };
    ceoACookie = `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: ceoRow.user_id, businessId: bizAId, branchId: branchA1Id, deviceInfo: 't' })).signedCookie}`;

    const mkStaff = async (email: string, name: string, role: keyof typeof ROLE_DEFAULT_PERMISSIONS, deptId: string | null, extra: string[] = []) => {
      const uid = dbClient.newId('usr');
      await db
        .prepare(`INSERT INTO users (id, email, full_name, password_hash, portal_type, email_verified) VALUES (?, ?, ?, 'h', 'staff', 1)`)
        .run(uid, email, name);
      const perms = Array.from(new Set([...ROLE_DEFAULT_PERMISSIONS[role], ...extra]));
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, employee_code, role, permissions_json, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        )
        .run(dbClient.newId('emp'), uid, bizAId, branchA1Id, deptId, `E-${uid.slice(-5)}`, role, JSON.stringify(perms));
      return `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: uid, businessId: bizAId, branchId: branchA1Id, deviceInfo: 't' })).signedCookie}`;
    };

    branch1MgrWithSettingsCookie = await mkStaff('bm1.cfg@heritagelagos.test', 'BM1 Settings', 'branch_manager', null, [
      PERMISSIONS.BUSINESS_SETTINGS_MANAGE,
    ]);
    deptA1CashierCookie = await mkStaff('cash1@heritagelagos.test', 'Cashier One', 'cashier', deptA1Id);

    const cust = await (
      await customerRegisterPost(
        makeReq('http://localhost/api/auth/register', 'POST', {
          fullName: 'Ada Guest',
          email: 'ada.p6a7@test.com',
          phone: '+2348094445556',
          password: 'CustomerPass6A7!',
        })
      )
    ).json();
    customerCookie = `${SESSION_COOKIE_NAME}=${(await createUserSession({ userId: cust.user.id, deviceInfo: 't' })).signedCookie}`;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete process.env.GNV_PAYSTACK_SECRET_KEY;
    delete process.env.GNV_PAYSTACK_PUBLIC_KEY;
    delete process.env.GNV_PAYSTACK_WEBHOOK_SECRET;
    await dbClient.closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore cleanup error
    }
  });

  it('1 & 2. Bank account creation & edits enforce branch ownership, reject foreign/invalid/inactive branches with audit logs & preserve global branchId=null', async () => {
    const db = await dbClient.getDb();

    // Cross-business branchId rejected (403) + audit + critical cross_tenant alert
    const crossBizAdd = await managerPaySettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'add_bank_account',
          bankName: 'GTBank',
          accountName: 'Tamper Branch',
          accountNumber: '0123456789',
          branchId: branchBId,
        },
        ceoACookie
      )
    );
    expect(crossBizAdd.status).toBe(403);

    // Non-existent branchId rejected (400) + audit
    const badBranchAdd = await managerPaySettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'add_bank_account',
          bankName: 'GTBank',
          accountName: 'Missing Branch',
          accountNumber: '0123456789',
          branchId: 'br_does_not_exist_999',
        },
        ceoACookie
      )
    );
    expect(badBranchAdd.status).toBe(400);

    // Inactive branch rejected (400) + audit
    const inactiveAdd = await managerPaySettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'add_bank_account',
          bankName: 'GTBank',
          accountName: 'Closed Branch',
          accountNumber: '0123456789',
          branchId: inactiveBranchAId,
        },
        ceoACookie
      )
    );
    expect(inactiveAdd.status).toBe(400);

    // Branch-scoped manager cannot assign another branch's bank account (403)
    const bmCrossAdd = await managerPaySettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'add_bank_account',
          bankName: 'Zenith',
          accountName: 'VI Override',
          accountNumber: '0987654321',
          branchId: branchA2Id,
        },
        branch1MgrWithSettingsCookie
      )
    );
    expect(bmCrossAdd.status).toBe(403);

    // Legitimate global business bank account (branchId omitted / null) succeeds (201)
    const globalAdd = await managerPaySettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'add_bank_account',
          bankName: 'Access Bank',
          accountName: 'Heritage Global Treasury',
          accountNumber: '0112233445',
          branchId: null,
        },
        ceoACookie
      )
    );
    expect(globalAdd.status).toBe(201);
    const addedId = (await globalAdd.json()).id as string;
    const savedRow = (await db.prepare(`SELECT branch_id FROM business_bank_accounts WHERE id = ?`).get(addedId)) as {
      branch_id: string | null;
    };
    expect(savedRow.branch_id).toBeNull();

    // Edit rejects foreign branchId (403) and allows assigning valid own branch or clearing back to null
    const crossEdit = await managerPaySettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'edit_bank_account', id: addedId, branchId: branchBId },
        ceoACookie
      )
    );
    expect(crossEdit.status).toBe(403);

    const assignBr = await managerPaySettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'edit_bank_account', id: addedId, branchId: branchA1Id },
        ceoACookie
      )
    );
    expect(assignBr.status).toBe(200);
    expect(((await db.prepare(`SELECT branch_id FROM business_bank_accounts WHERE id = ?`).get(addedId)) as { branch_id: string | null }).branch_id).toBe(
      branchA1Id
    );

    const resetGlobal = await managerPaySettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'edit_bank_account', id: addedId, branchId: null },
        ceoACookie
      )
    );
    expect(resetGlobal.status).toBe(200);
    expect(((await db.prepare(`SELECT branch_id FROM business_bank_accounts WHERE id = ?`).get(addedId)) as { branch_id: string | null }).branch_id).toBeNull();

    // Verify suspicious branch assignment audit logs were recorded
    const audits = (await db.prepare(`SELECT action FROM audit_logs WHERE business_id = ?`).all(bizAId)) as Array<{ action: string }>;
    const auditActions = new Set(audits.map((a) => a.action));
    expect(auditActions.has('bank_account_cross_business_branch_rejected')).toBe(true);
    expect(auditActions.has('bank_account_invalid_branch_rejected')).toBe(true);
    expect(auditActions.has('bank_account_inactive_branch_rejected')).toBe(true);
    expect(auditActions.has('bank_account_cross_branch_rejected')).toBe(true);
  });

  it('3. All four remediated endpoints execute inside withTenantTransaction(businessId) & enforce cross-branch/tenant guards + subscription isolation', async () => {
    const db = await dbClient.getDb();
    const tenantTxSpy = vi.spyOn(dbClient, 'withTenantTransaction');

    // A) /api/sync/batch uses withTenantTransaction(bizAId) & blocks cross-branch sync
    tenantTxSpy.mockClear();
    const syncRes = await syncBatchPost(
      makeReq(
        'http://localhost/api/sync/batch',
        'POST',
        {
          items: [
            {
              clientTxId: 'sync-6a7-ok-1',
              type: 'pos_order',
              createdAt: new Date().toISOString(),
              payload: {
                branchId: branchA1Id,
                customerName: 'Sync Walk-in',
                items: [{ productId: prodA1Id, quantity: 1 }],
                payments: [{ method: 'cash', amount: 11250 }],
              },
            },
            {
              clientTxId: 'sync-6a7-xbranch-2',
              type: 'pos_order',
              createdAt: new Date().toISOString(),
              payload: {
                branchId: branchBId,
                customerName: 'Cross Biz Sync',
                items: [{ productId: prodA1Id, quantity: 1 }],
              },
            },
          ],
        },
        deptA1CashierCookie
      )
    );
    expect(syncRes.status).toBe(200);
    const syncJson = await syncRes.json();
    expect(syncJson.results[0].status).toBe('committed');
    expect(syncJson.results[1].status).toBe('rejected');
    expect(tenantTxSpy.mock.calls.some((c) => c[0] === bizAId)).toBe(true);

    // B) /api/manager/payments/settings set_default_bank_account & update_payment_method use withTenantTransaction(bizAId)
    tenantTxSpy.mockClear();
    const setDefaultRes = await managerPaySettingsPost(
      makeReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'update_payment_method', methodKey: 'cash', isEnabled: true },
        ceoACookie
      )
    );
    expect(setDefaultRes.status).toBe(200);
    expect(tenantTxSpy.mock.calls.some((c) => c[0] === bizAId)).toBe(true);

    // C) /api/staff/cashier uses withTenantTransaction(bizAId) & blocks cross-business/cross-branch departments
    expect(
      (await staffCashierGet(makeReq(`http://localhost/api/staff/cashier?departmentId=${deptBId}`, 'GET', undefined, ceoACookie))).status
    ).toBe(403);
    expect(
      (
        await staffCashierPost(
          makeReq(
            'http://localhost/api/staff/cashier',
            'POST',
            { action: 'open', departmentId: deptA2Id, openingCash: 5000 },
            deptA1CashierCookie
          )
        )
      ).status
    ).toBe(403);

    tenantTxSpy.mockClear();
    const cashOpen = await staffCashierPost(
      makeReq(
        'http://localhost/api/staff/cashier',
        'POST',
        { action: 'open', departmentId: deptA1Id, openingCash: 10000 },
        deptA1CashierCookie
      )
    );
    expect(cashOpen.status).toBe(201);
    expect(tenantTxSpy.mock.calls.some((c) => c[0] === bizAId)).toBe(true);

    // D) /api/webhooks/subscription/paystack preserves GNV scope separation & runs inside withTenantTransaction(bizAId)
    const inv = await createSubscriptionInvoice(db, {
      businessId: bizAId,
      planCodeOrId: 'professional',
      billingAction: 'renewal',
    });
    const subInit = await initiateGnvSubscriptionGatewayPayment(db, {
      businessId: bizAId,
      invoiceId: String(inv.id),
      provider: 'paystack',
      payerEmail: 'ceo@heritagelagos.test',
    });

    // Reject customer scope on subscription webhook (400)
    const badScope = await subWebhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'charge.success', data: { reference: subInit.paymentRef, metadata: { scope: 'business_customer' } } }),
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(badScope.status).toBe(400);

    // Valid signed GNV Paystack subscription webhook activates subscription via withTenantTransaction(bizAId)
    // and NEVER creates any row in tenant customer `payments`
    const beforeCustPays = ((await db.prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE business_id = ?`).get(bizAId)) as { cnt: number }).cnt;
    const subWhBody = JSON.stringify({
      event: 'charge.success',
      data: {
        id: 'PSK-GNV-SUB-6A7',
        reference: subInit.paymentRef,
        status: 'success',
        amount: Math.round(Number(inv.total_amount) * 100),
        currency: String(inv.currency || 'NGN'),
        metadata: { scope: 'gnv_subscription', businessId: bizAId },
      },
    });
    tenantTxSpy.mockClear();
    const subWhRes = await subWebhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-paystack-signature': signPaystack(subWhBody, gnvSecret),
        },
        body: subWhBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(subWhRes.status).toBe(200);
    expect((await subWhRes.json()).paid).toBe(true);
    expect(tenantTxSpy.mock.calls.some((c) => c[0] === bizAId)).toBe(true);

    const afterCustPays = ((await db.prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE business_id = ?`).get(bizAId)) as { cnt: number }).cnt;
    expect(afterCustPays).toBe(beforeCustPays);

    tenantTxSpy.mockRestore();
  });

  it('4. Refund recovery scheduler rejects unauthorized cron requests, serializes concurrent workers & avoids double balance decrement with duplicate webhooks', async () => {
    const db = await dbClient.getDb();
    vi.stubEnv('CRON_SECRET', 'phase6a7-strong-cron-secret-32chars');

    expect((await cronRefundRecoveryGet(makeReq('http://localhost/api/cron/refund-recovery', 'GET'))).status).toBe(401);
    expect(
      (
        await cronRefundRecoveryGet(
          makeReq('http://localhost/api/cron/refund-recovery', 'GET', undefined, undefined, {
            authorization: 'Bearer wrong-cron-secret',
          })
        )
      ).status
    ).toBe(401);

    // Create paid online order
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';
    let postRefundCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://api.paystack.co/transaction/initialize')) {
        return new Response(
          JSON.stringify({ status: true, data: { authorization_url: 'https://checkout.paystack.com/p6a7', reference: 'PSK-6A7-RFD-1' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('https://api.paystack.co/transaction/verify/')) {
        return new Response(
          JSON.stringify({ status: true, data: { status: 'success', amount: 1125000, currency: 'NGN', reference: 'PSK-6A7-RFD-1' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://api.paystack.co/refund') {
        postRefundCalls += 1;
        return new Response(JSON.stringify({ status: true }), { status: 200 });
      }
      if (url.startsWith('https://api.paystack.co/refund?transaction=PSK-6A7-RFD-1')) {
        await new Promise((r) => setTimeout(r, 35));
        return new Response(
          JSON.stringify({ status: true, data: [{ id: 'RFD-6A7-CONC', status: 'processed', amount: 1125000 }] }),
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

      // Insert stale (>10m) 'processing' refund lock
      const opKey = `rfd:${ord.folioId}:6a7-conc`;
      await db
        .prepare(
          `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, status, response_json)
           VALUES (?, ?, ?, 'folio_refund', ?, 'processing', ?)`
        )
        .run(
          dbClient.newId('syn'),
          bizAId,
          opKey,
          ord.folioId,
          JSON.stringify({
            operationKey: opKey,
            folioId: ord.folioId,
            paymentMethod: 'paystack',
            amount: ord.totalAmount,
            reason: 'Phase 6A.7 recovery check',
            origRef: 'PSK-6A7-RFD-1',
            processingStartedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
          })
        );

      // Concurrent cron requests: strictly one runs sweep & reconciles, second skips cleanly
      const [c1, c2] = await Promise.all([
        cronRefundRecoveryGet(
          makeReq('http://localhost/api/cron/refund-recovery', 'GET', undefined, undefined, {
            authorization: 'Bearer phase6a7-strong-cron-secret-32chars',
          })
        ),
        cronRefundRecoveryGet(
          makeReq('http://localhost/api/cron/refund-recovery', 'GET', undefined, undefined, {
            authorization: 'Bearer phase6a7-strong-cron-secret-32chars',
          })
        ),
      ]);
      expect(c1.status).toBe(200);
      expect(c2.status).toBe(200);
      const [j1, j2] = await Promise.all([c1.json(), c2.json()]);
      expect(j1.recoveredCompleted + j2.recoveredCompleted).toBe(1);
      expect(j1.overlapSkipped || j2.overlapSkipped).toBe(true);
      expect(postRefundCalls).toBe(0);

      // Duplicate Paystack refund.processed webhook with matching refund ID does NOT decrement again
      const whBody = JSON.stringify({
        event: 'refund.processed',
        data: {
          id: 'RFD-6A7-CONC',
          reference: 'PSK-6A7-RFD-1',
          status: 'refunded',
          amount: 1125000,
          currency: 'NGN',
          metadata: { scope: 'business_customer', businessId: bizAId, folioId: ord.folioId, orderId: ord.orderId },
        },
      });
      const whRes = await customerWebhookPost(
        new NextRequest('http://localhost/api/webhooks/payments/paystack', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-paystack-signature': signPaystack(whBody, tenantWebhookA),
          },
          body: whBody,
        }),
        { params: Promise.resolve({ provider: 'paystack' }) }
      );
      expect(whRes.status).toBe(200);

      const folioAfter = (await db
        .prepare(`SELECT total_paid, total_refunded FROM customer_folios WHERE id = ?`)
        .get(ord.folioId)) as { total_paid: number; total_refunded: number };
      expect(folioAfter.total_paid).toBe(0);
      expect(folioAfter.total_refunded).toBeCloseTo(ord.totalAmount, 2);

      const refundRows = ((await db
        .prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE folio_id = ? AND payment_type = 'refund' AND status = 'completed'`)
        .get(ord.folioId)) as { cnt: number }).cnt;
      expect(refundRows).toBe(1);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    }
  });
});
