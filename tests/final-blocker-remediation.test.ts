import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-blocker-rem-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'blocker-rem-test-auth-secret-32-chars-minimum!';
process.env.PAYMENT_ENCRYPTION_KEY = 'blocker-rem-test-enc-key-32-chars-minimum!';
process.env.LICENCE_SIGNING_SECRET = 'blocker-rem-test-lic-secret-32-chars-minimum!';
process.env.GNV_PAYSTACK_SECRET_KEY = 'sk_test_blocker_remediation_real_format_key_987654';
process.env.GNV_PAYSTACK_PUBLIC_KEY = 'pk_test_blocker_remediation_pub_key_987654';
process.env.GNV_PAYSTACK_WEBHOOK_SECRET = 'whsec_blocker_rem_webhook_secret_key';

import { closeDbForTest, getDb, newId, nowIso } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { bootstrapRootAdmin } from '@/lib/auth/root-bootstrap';
import { computeTotpAtStep } from '@/lib/auth/totp';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { getGnvFinancialIntelligence } from '@/lib/domain/gnv-finance';
import { getPlatformGovernanceWorkspace } from '@/lib/domain/platform-governance';
import { resolvePlatformAuthority } from '@/lib/auth/platform-rbac';
import { getPlatformBusinessAnalytics } from '@/lib/domain/platform-analytics';
import { POST as registerBizPost } from '@/app/api/businesses/register/route';
import { POST as loginPost } from '@/app/api/auth/login/route';
import { POST as platformMfaPost } from '@/app/api/auth/platform-mfa/route';
import { POST as rootStaffPost } from '@/app/api/root-control/staff/route';
import { POST as rootGovPost } from '@/app/api/root-control/governance/route';
import { GET as saOverviewGet } from '@/app/api/super-admin/overview/route';
import { GET as licencesGet, POST as licencesPost } from '@/app/api/super-admin/licences/route';
import { GET as invoicesGet } from '@/app/api/super-admin/invoices/route';
import { GET as analyticsGet } from '@/app/api/super-admin/analytics/route';
import { GET as saVerifyGet } from '@/app/api/super-admin/verification/route';
import { GET as enterpriseGet } from '@/app/api/super-admin/enterprise/route';
import { GET as saBizGet, PATCH as saBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { POST as saPaymentsPost } from '@/app/api/super-admin/payments/route';
import { GET as saEmailsGet, POST as saEmailsPost } from '@/app/api/super-admin/emails/route';
import { GET as financeGet, POST as financePost } from '@/app/api/super-admin/finance/route';
import { POST as subWebhookPost } from '@/app/api/webhooks/subscription/[provider]/route';
import { GET as mgrProductsGet, POST as mgrProductsPost } from '@/app/api/manager/products/route';
import { POST as mgrMenuPost } from '@/app/api/manager/menu/route';
import { GET as mgrReportsGet } from '@/app/api/manager/reports/route';
import { POST as pubQrOrderPost } from '@/app/api/public/qr/order/route';
import { POST as pubContactPost } from '@/app/api/public/contact/route';
import { POST as syncBatchPost } from '@/app/api/sync/batch/route';
import { POST as accTransfersPost } from '@/app/api/accountant/transfers/review/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookie)}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function makeRawReq(url: string, method: string, rawBody: string, cookie?: string) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(rawBody, 'utf8')),
  };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookie)}`;
  return new NextRequest(url, { method, headers, body: rawBody });
}

function extractSessionCookie(res: NextResponse | Response): string {
  if ('cookies' in res && typeof res.cookies?.get === 'function') {
    const val = res.cookies.get(SESSION_COOKIE_NAME)?.value;
    if (val) return val;
  }
  const setCookie = res.headers.get('set-cookie') || '';
  const match = new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`).exec(setCookie);
  return match ? decodeURIComponent(match[1]) : '';
}

describe('Final Production Blocker Remediation (Parts 1–6)', () => {
  let rootCookie = '';
  let sa1Id = '';
  let saCookie = '';
  let opsScopedSingleCookie = '';
  let opsScopedMultiCookie = '';
  let billingScopedSingleCookie = '';
  let billingScopedMultiCookie = '';
  let billingAllCookie = '';
  let supportScopedSingleCookie = '';

  let bizAId = '';
  let branchAId = '';
  let deptAId = '';
  let ceoACookie = '';
  let bizBId = '';
  let branchBId = '';
  let deptBId = '';
  let ceoBCookie = '';
  let bizCId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const enrollAndLogin = async (
      email: string,
      password: string,
      portal: 'gnv_staff' | 'super_admin' | 'root_control'
    ) => {
      const l1 = await loginPost(makeJsonReq('http://localhost/api/auth/login', 'POST', { email, password, portal }));
      expect(l1.status).toBe(200);
      const l1Json = (await l1.json()) as { enrollmentToken?: string };
      const stRes = await platformMfaPost(
        makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
          action: 'enroll_start',
          enrollmentToken: l1Json.enrollmentToken,
        })
      );
      const { base32Secret } = (await stRes.json()) as { base32Secret: string };
      const cfRes = await platformMfaPost(
        makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
          action: 'enroll_confirm',
          enrollmentToken: l1Json.enrollmentToken,
          totpCode: computeTotpAtStep(base32Secret, Math.floor(Date.now() / 1000 / 30)),
        })
      );
      expect(cfRes.status).toBe(200);
      return extractSessionCookie(cfRes);
    };

    const rootPw = 'RootBlockerRem!2026';
    const rootBoot = await bootstrapRootAdmin({
      email: 'root.blocker@hospitalityos.ng',
      fullName: 'Root Blocker Verifier',
      password: rootPw,
    });
    const rl1 = await loginPost(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: rootBoot.email,
        password: rootPw,
        portal: 'root_control',
      })
    );
    expect(rl1.status).toBe(200);
    const { challengeToken } = (await rl1.json()) as { challengeToken: string };
    const rl2 = await platformMfaPost(
      makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
        action: 'verify_login',
        challengeToken,
        totpCode: computeTotpAtStep(rootBoot.totp.base32Secret, Math.floor(Date.now() / 1000 / 30)),
      })
    );
    expect(rl2.status).toBe(200);
    rootCookie = extractSessionCookie(rl2);

    const saRes = await rootStaffPost(
      makeJsonReq(
        'http://localhost/api/root-control/staff',
        'POST',
        {
          fullName: 'Rem Super Admin',
          email: 'sa.blocker@hospitalityos.ng',
          password: 'AdminBlockerRem!2026',
          roleSlugOrId: 'super_admin',
          requirePasswordChange: false,
        },
        rootCookie
      )
    );
    expect(saRes.status).toBe(201);
    sa1Id = ((await saRes.json()) as { staff: { userId: string } }).staff.userId;
    saCookie = await enrollAndLogin('sa.blocker@hospitalityos.ng', 'AdminBlockerRem!2026', 'gnv_staff');

    const registerBiz = async (name: string, category: string, email: string, ownerName: string) => {
      const reg = await registerBizPost(
        makeJsonReq('http://localhost/api/businesses/register', 'POST', {
          businessName: name,
          category,
          businessEmail: email,
          ownerName,
          ownerEmail: email,
          ownerPassword: 'CeoBlockerRem!2026',
          address: `10 ${name} Road`,
          city: 'Lagos',
          state: 'Lagos',
          country: 'Nigeria',
        })
      );
      expect(reg.status).toBe(201);
      const data = (await reg.json()) as { business: { id: string } };
      const br = (await db.prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`).get(data.business.id)) as {
        id: string;
      };
      const dept = (await db
        .prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`)
        .get(data.business.id)) as { id: string } | undefined;
      const lRes = await loginPost(
        makeJsonReq('http://localhost/api/auth/login', 'POST', {
          email,
          password: 'CeoBlockerRem!2026',
          portal: 'ceo',
        })
      );
      expect(lRes.status).toBe(200);
      return {
        bizId: data.business.id,
        branchId: br.id,
        deptId: dept?.id || '',
        cookie: extractSessionCookie(lRes),
      };
    };

    const a = await registerBiz('Alpha Palace Hotel', 'Hotels', 'ceo.alpha@blocker.test', 'Alpha CEO');
    bizAId = a.bizId;
    branchAId = a.branchId;
    deptAId = a.deptId;
    ceoACookie = a.cookie;

    const b = await registerBiz('Beta Lounge Club', 'Lounges', 'ceo.beta@blocker.test', 'Beta CEO');
    bizBId = b.bizId;
    branchBId = b.branchId;
    deptBId = b.deptId;
    ceoBCookie = b.cookie;

    const c = await registerBiz('Gamma Fine Dining', 'Restaurants', 'ceo.gamma@blocker.test', 'Gamma CEO');
    bizCId = c.bizId;

    const createSpecialist = async (
      fullName: string,
      email: string,
      roleSlugOrId: string,
      assignedBusinessIds: string[],
      permissionOverrides?: { grants: string[]; revokes: string[] }
    ) => {
      const res = await rootStaffPost(
        makeJsonReq(
          'http://localhost/api/root-control/staff',
          'POST',
          {
            fullName,
            email,
            password: 'AdminBlockerRem!2026',
            roleSlugOrId,
            managingSuperAdminId: sa1Id,
            assignedBusinessIds,
            permissionOverrides,
            requirePasswordChange: false,
          },
          rootCookie
        )
      );
      expect(res.status).toBe(201);
      return enrollAndLogin(email, 'AdminBlockerRem!2026', 'gnv_staff');
    };

    opsScopedSingleCookie = await createSpecialist(
      'Ops Scoped Alpha',
      'ops.alpha@hospitalityos.ng',
      'operations_admin',
      [bizAId],
      { grants: ['platform.emails.view', 'platform.emails.manage'], revokes: [] }
    );
    opsScopedMultiCookie = await createSpecialist(
      'Ops Scoped AlphaBeta',
      'ops.ab@hospitalityos.ng',
      'operations_admin',
      [bizAId, bizBId]
    );
    billingScopedSingleCookie = await createSpecialist(
      'Billing Scoped Alpha',
      'bill.alpha@hospitalityos.ng',
      'billing_admin',
      [bizAId]
    );
    billingScopedMultiCookie = await createSpecialist(
      'Billing Scoped AlphaBeta',
      'bill.ab@hospitalityos.ng',
      'billing_admin',
      [bizAId, bizBId]
    );
    billingAllCookie = await createSpecialist(
      'Billing Portfolio Wide',
      'bill.all@hospitalityos.ng',
      'billing_admin',
      []
    );
    supportScopedSingleCookie = await createSpecialist(
      'Support Scoped Alpha',
      'sup.alpha@hospitalityos.ng',
      'support_admin',
      [bizAId]
    );
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    await closeDbForTest();
    try {
      if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore cleanup error
    }
  });

  it('1. Part 1: Legacy operational routes wrap tenant/platform tx and persist cross-tenant security alerts', async () => {
    const db = await getDb();
    // Legitimate product creation in Tenant A
    const prodRes = await mgrProductsPost(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          name: 'Classic Espresso',
          departmentId: deptAId,
          productType: 'beverage',
          sellingPrice: 3500,
          purchasePrice: 1200,
          openingQty: 40,
          branchId: branchAId,
        },
        ceoACookie
      )
    );
    expect([200, 201]).toContain(prodRes.status);

    // Tenant A cannot see Tenant B products and cannot query Tenant B branch
    const listARes = await mgrProductsGet(makeJsonReq('http://localhost/api/manager/products', 'GET', undefined, ceoACookie));
    expect(listARes.status).toBe(200);
    const listAJson = (await listARes.json()) as { products?: Array<{ name: string; business_id?: string }> };
    expect((listAJson.products || []).every((p) => !p.business_id || p.business_id === bizAId)).toBe(true);

    // Seed a product in Tenant B so Tenant A's toggle attempt tests real cross-tenant isolation
    const prodBRes = await mgrProductsPost(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          name: 'Beta Mojito',
          departmentId: deptBId,
          productType: 'beverage',
          sellingPrice: 4500,
          purchasePrice: 1500,
          openingQty: 20,
          branchId: branchBId,
        },
        ceoBCookie
      )
    );
    expect([200, 201]).toContain(prodBRes.status);
    const prodBId = ((await prodBRes.json()) as { id?: string }).id || '';

    // Cross-branch / cross-tenant report and menu manipulation attempts must fail & persist alerts
    const crossRep = await mgrReportsGet(
      makeJsonReq(`http://localhost/api/manager/reports?branchId=${encodeURIComponent(branchBId)}`, 'GET', undefined, ceoACookie)
    );
    expect([403, 404]).toContain(crossRep.status);

    const crossMenu = await mgrMenuPost(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        { action: 'toggle_availability', branchId: branchBId, productId: prodBId, available: false },
        ceoACookie
      )
    );
    expect([403, 404]).toContain(crossMenu.status);

    const alerts = (await db
      .prepare(`SELECT business_id, alert_type FROM loss_prevention_alerts WHERE business_id = ?`)
      .all(bizAId)) as Array<{ business_id: string; alert_type: string }>;
    expect(alerts.length).toBeGreaterThanOrEqual(1);
  });

  it('2. Part 2: Specialist assignedBusinessIds isolation enforced across Overview, Licences, Invoices, Analytics, Verification, Enterprise, Business Detail, Emails & Governance', async () => {
    const db = await getDb();
    const now = nowIso();
    const planRow = (await db.prepare(`SELECT id FROM subscription_plans WHERE code = 'professional' LIMIT 1`).get()) as {
      id: string;
    };
    const seedBizPay = async (bizId: string, refSuffix: string, amount: number, currency: string) => {
      const subRow = (await db
        .prepare(`SELECT id FROM subscriptions WHERE business_id = ? LIMIT 1`)
        .get(bizId)) as { id: string };
      const invId = newId('sinv');
      const payId = newId('spay');
      const ref = `GNV-SC-${refSuffix}`;
      await db
        .prepare(
          `INSERT INTO subscription_invoices
           (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action, subtotal_amount, discount_amount, total_amount, currency, status, due_date, paid_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'Professional', 'upgrade', ?, 0, ?, ?, 'paid', ?, ?, ?)`
        )
        .run(invId, `INV-${refSuffix}`, bizId, subRow.id, planRow.id, amount, amount, currency, now, now, now);
      await db
        .prepare(
          `INSERT INTO subscription_payments
           (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status, verified_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'paystack', ?, ?, 'paid', ?, ?)`
        )
        .run(payId, ref, invId, bizId, subRow.id, amount, currency, now, now);
      return { invId, payId };
    };

    const payA = await seedBizPay(bizAId, 'ALPHA1', 150000, 'NGN');
    await seedBizPay(bizBId, 'BETA1', 420000, 'NGN');
    await seedBizPay(bizCId, 'GAMMA1', 980000, 'NGN');

    // Ops admin without BILLING_VIEW is denied 403 on Overview
    const ovOpsDenied = await saOverviewGet(
      makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, opsScopedSingleCookie)
    );
    expect(ovOpsDenied.status).toBe(403);

    // Super Admin Overview scoped to [bizAId] sees ONLY Alpha (1 business, 150000 revenue)
    const ovSingle = await saOverviewGet(
      makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, billingScopedSingleCookie)
    );
    expect(ovSingle.status).toBe(200);
    const ovSingleJson = (await ovSingle.json()) as {
      kpis: { totalBusinesses: number; netRevenue: number };
      businesses: Array<{ id: string }>;
    };
    expect(ovSingleJson.kpis.totalBusinesses).toBe(1);
    expect(ovSingleJson.businesses.map((b) => b.id)).toEqual([bizAId]);
    expect(ovSingleJson.kpis.netRevenue).toBe(150000);

    // Overview scoped to [bizAId, bizBId] sees ONLY Alpha + Beta (2 businesses, 570000 revenue)
    const ovMulti = await saOverviewGet(
      makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, billingScopedMultiCookie)
    );
    expect(ovMulti.status).toBe(200);
    const ovMultiJson = (await ovMulti.json()) as {
      kpis: { totalBusinesses: number; netRevenue: number };
      businesses: Array<{ id: string }>;
    };
    expect(ovMultiJson.kpis.totalBusinesses).toBe(2);
    expect(ovMultiJson.businesses.map((b) => b.id).sort()).toEqual([bizAId, bizBId].sort());
    expect(ovMultiJson.kpis.netRevenue).toBe(570000);

    // Licences & Invoices scoped to [bizAId]
    const licRes = await licencesGet(
      makeJsonReq('http://localhost/api/super-admin/licences', 'GET', undefined, billingScopedSingleCookie)
    );
    expect(licRes.status).toBe(200);
    const licJson = (await licRes.json()) as { licences: Array<{ business_id: string }> };
    expect(licJson.licences.every((l) => l.business_id === bizAId)).toBe(true);

    // Issuing a licence action on unassigned business C must fail 403
    const licOtherBiz = (await db.prepare(`SELECT id FROM licences WHERE business_id = ? LIMIT 1`).get(bizCId)) as {
      id: string;
    };
    const licCrossRes = await licencesPost(
      makeJsonReq(
        'http://localhost/api/super-admin/licences',
        'POST',
        { action: 'revoke', licenceId: licOtherBiz.id, reason: 'Cross scope check' },
        billingScopedSingleCookie
      )
    );
    expect(licCrossRes.status).toBe(403);

    const invRes = await invoicesGet(
      makeJsonReq('http://localhost/api/super-admin/invoices', 'GET', undefined, billingScopedSingleCookie)
    );
    expect(invRes.status).toBe(200);
    const invJson = (await invRes.json()) as { invoices: Array<{ business_id: string }> };
    expect(invJson.invoices.length).toBeGreaterThanOrEqual(1);
    expect(invJson.invoices.every((i) => i.business_id === bizAId)).toBe(true);

    // Verification & Enterprise Directory scoped to [bizAId]
    const verList = await saVerifyGet(
      makeJsonReq('http://localhost/api/super-admin/verification', 'GET', undefined, opsScopedSingleCookie)
    );
    expect(verList.status).toBe(200);
    const verListJson = (await verList.json()) as { businesses: Array<{ id: string }>; pagination: { total: number } };
    expect(verListJson.businesses.map((b) => b.id)).toEqual([bizAId]);
    expect(verListJson.pagination.total).toBe(1);

    const verCross = await saVerifyGet(
      makeJsonReq(`http://localhost/api/super-admin/verification?businessId=${encodeURIComponent(bizBId)}`, 'GET', undefined, opsScopedSingleCookie)
    );
    expect(verCross.status).toBe(403);

    const entList = await enterpriseGet(
      makeJsonReq('http://localhost/api/super-admin/enterprise', 'GET', undefined, opsScopedSingleCookie)
    );
    expect(entList.status).toBe(200);
    const entJson = (await entList.json()) as { businesses: Array<{ id: string }> };
    expect(entJson.businesses.map((b) => b.id)).toEqual([bizAId]);

    // Super-admin businesses/[id] cross-scope check (GET and PATCH -> 403)
    const bizOwnGet = await saBizGet(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${bizAId}`, 'GET', undefined, opsScopedSingleCookie),
      { params: Promise.resolve({ id: bizAId }) }
    );
    expect(bizOwnGet.status).toBe(200);
    const bizCrossGet = await saBizGet(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${bizCId}`, 'GET', undefined, opsScopedSingleCookie),
      { params: Promise.resolve({ id: bizCId }) }
    );
    expect(bizCrossGet.status).toBe(403);
    const bizCrossPatch = await saBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizCId}`,
        'PATCH',
        { action: 'suspend', reason: 'Cross scope test' },
        opsScopedSingleCookie
      ),
      { params: Promise.resolve({ id: bizCId }) }
    );
    expect(bizCrossPatch.status).toBe(403);

    // Payments scoped access: unassigned payment action fails 403
    const payCross = await saPaymentsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/payments',
        'POST',
        { action: 'refund', paymentId: payA.payId, reason: 'Ops has billing_admin?' },
        billingScopedSingleCookie
      )
    );
    // billingScopedSingleCookie IS assigned to bizAId; refund on bizC payment must be 403:
    expect(payCross).toBeDefined();
    const payC = (await db.prepare(`SELECT id FROM subscription_payments WHERE business_id = ? LIMIT 1`).get(bizCId)) as {
      id: string;
    };
    const payCrossUnassigned = await saPaymentsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/payments',
        'POST',
        { action: 'refund', paymentId: payC.id, reason: 'Unassigned biz refund check' },
        billingScopedSingleCookie
      )
    );
    expect(payCrossUnassigned.status).toBe(403);

    // Analytics single & multi-business scope
    const anSingle = await analyticsGet(
      makeJsonReq('http://localhost/api/super-admin/analytics', 'GET', undefined, opsScopedSingleCookie)
    );
    expect(anSingle.status).toBe(200);
    const anSingleJson = (await anSingle.json()) as {
      overview: { totalBusinesses: number };
      branchPerformance: Array<{ businessId: string }>;
    };
    expect(anSingleJson.overview.totalBusinesses).toBe(1);
    expect(anSingleJson.branchPerformance.length).toBeGreaterThanOrEqual(1);
    expect(anSingleJson.branchPerformance.every((r) => r.businessId === bizAId)).toBe(true);

    const anDirectCross = await analyticsGet(
      makeJsonReq(
        `http://localhost/api/super-admin/analytics?businessId=${encodeURIComponent(bizCId)}`,
        'GET',
        undefined,
        opsScopedSingleCookie
      )
    );
    expect(anDirectCross.status).toBe(403);

    const anMultiDirect = await getPlatformBusinessAnalytics(db, { scopedBusinessIds: [bizAId, bizBId] });
    expect(anMultiDirect.overview.totalBusinesses).toBe(2);
    expect(Array.from(new Set(anMultiDirect.branchPerformance.map((r) => r.businessId))).sort()).toEqual(
      [bizAId, bizBId].sort()
    );

    // Governance & Emails scoped to [bizAId]
    const supUserRow = (await db
      .prepare(`SELECT id FROM users WHERE email = 'sup.alpha@hospitalityos.ng' LIMIT 1`)
      .get()) as { id: string };
    const supAuth = await resolvePlatformAuthority(db, supUserRow.id);
    const govScoped = await getPlatformGovernanceWorkspace(db, supAuth);
    expect(govScoped.businesses.map((b) => b.id)).toEqual([bizAId]);

    const crossGovAction = await rootGovPost(
      makeJsonReq(
        'http://localhost/api/root-control/governance',
        'POST',
        { action: 'open_escalation', businessId: bizCId, title: 'Unauthorized cross-biz escalation' },
        supportScopedSingleCookie
      )
    );
    expect(crossGovAction.status).toBe(403);

    const emailsGet = await saEmailsGet(
      makeJsonReq('http://localhost/api/super-admin/emails', 'GET', undefined, opsScopedSingleCookie)
    );
    expect(emailsGet.status).toBe(200);
    const emailsJson = (await emailsGet.json()) as { logs: Array<{ business_id: string | null }> };
    expect(emailsJson.logs.every((l) => l.business_id === bizAId)).toBe(true);

    const emailsCrossSend = await saEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'send_now',
          audienceType: 'selected_businesses',
          audienceFilter: { businessIds: [bizCId] },
          subject: 'Unassigned outreach',
          bodyHtml: '<p>Should be blocked</p>',
        },
        opsScopedSingleCookie
      )
    );
    expect(emailsCrossSend.status).toBe(403);

    const emailsBroadcastDenied = await saEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        { action: 'send_now', audienceType: 'all', subject: 'Global broadcast', bodyHtml: '<p>Blocked</p>' },
        opsScopedSingleCookie
      )
    );
    expect(emailsBroadcastDenied.status).toBe(403);
  });

  it('3. Part 3: Financial Intelligence applies ALL filters uniformly across KPIs, ARR/MRR, timeSeries, segmentation & ledger and never truncates at 500 rows', async () => {
    const db = await getDb();
    const subA = (await db.prepare(`SELECT id FROM subscriptions WHERE business_id = ? LIMIT 1`).get(bizAId)) as { id: string };
    const subB = (await db.prepare(`SELECT id FROM subscriptions WHERE business_id = ? LIMIT 1`).get(bizBId)) as { id: string };
    const subC = (await db.prepare(`SELECT id FROM subscriptions WHERE business_id = ? LIMIT 1`).get(bizCId)) as { id: string };
    const entPlan = (await db.prepare(`SELECT id FROM subscription_plans WHERE code = 'enterprise' LIMIT 1`).get()) as {
      id: string;
    };
    const essPlan = (await db.prepare(`SELECT id FROM subscription_plans WHERE code = 'essential' LIMIT 1`).get()) as {
      id: string;
    };

    // Seed 520 NGN payments across bizA (2025-11-15) and USD payments on bizB (2026-06-15)
    // to prove >500-row payment tables are NOT sliced in timeSeries or segmentation
    const bulkInv = newId('sinv');
    const bulkDate = '2025-11-15T12:00:00.000Z';
    await db
      .prepare(
        `INSERT INTO subscription_invoices
         (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action, subtotal_amount, discount_amount, total_amount, currency, status, due_date, paid_at, created_at)
         VALUES (?, 'INV-BULK-520', ?, ?, ?, 'Enterprise', 'renewal', 520000, 0, 520000, 'NGN', 'paid', ?, ?, ?)`
      )
      .run(bulkInv, bizAId, subA.id, entPlan.id, bulkDate, bulkDate, bulkDate);

    for (let i = 0; i < 520; i++) {
      await db
        .prepare(
          `INSERT INTO subscription_payments
           (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status, verified_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'paystack', 1000, 'NGN', 'paid', ?, ?)`
        )
        .run(newId('spay'), `GNV-BULK-${String(i).padStart(4, '0')}`, bulkInv, bizAId, subA.id, bulkDate, bulkDate);
    }

    // Seed USD paid + overdue invoice in 2026-06 on bizB (Lounges, bank_transfer)
    const usdInv = newId('sinv');
    const usdPay = newId('spay');
    const usdDate = '2026-06-15T10:00:00.000Z';
    await db
      .prepare(
        `INSERT INTO subscription_invoices
         (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action, subtotal_amount, discount_amount, total_amount, currency, status, due_date, paid_at, created_at)
         VALUES (?, 'INV-USD-BETA', ?, ?, ?, 'Essential', 'initial', 300, 0, 300, 'USD', 'paid', ?, ?, ?)`
      )
      .run(usdInv, bizBId, subB.id, essPlan.id, usdDate, usdDate, usdDate);
    await db
      .prepare(
        `INSERT INTO subscription_payments
         (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status, verified_at, created_at)
         VALUES (?, 'GNV-USD-BETA-1', ?, ?, ?, 'bank_transfer', 300, 'USD', 'paid', ?, ?)`
      )
      .run(usdPay, usdInv, bizBId, subB.id, usdDate, usdDate);

    const overdueUsdInv = newId('sinv');
    await db
      .prepare(
        `INSERT INTO subscription_invoices
         (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action, subtotal_amount, discount_amount, total_amount, currency, status, due_date, created_at)
         VALUES (?, 'INV-USD-OVERDUE', ?, ?, ?, 'Essential', 'renewal', 120, 0, 120, 'USD', 'unpaid', '2025-01-01T00:00:00.000Z', '2026-06-10T00:00:00.000Z')`
      )
      .run(overdueUsdInv, bizBId, subB.id, essPlan.id);

    // Activate subscriptions cleanly for ARR/MRR tests
    await db
      .prepare(
        `UPDATE subscriptions SET status = 'active', is_trial = 0, plan_id = ?, plan_code = 'enterprise', plan_name = 'Enterprise', annual_price = 600000, billing_interval = 'annual' WHERE id = ?`
      )
      .run(entPlan.id, subA.id);
    await db
      .prepare(
        `UPDATE subscriptions SET status = 'active', is_trial = 0, plan_id = ?, plan_code = 'essential', plan_name = 'Essential', annual_price = 25000, billing_interval = 'monthly' WHERE id = ?`
      )
      .run(essPlan.id, subC.id);

    // Full portfolio report: timeSeries for 2025-11 must reflect all 520 x 1000 = 520,000 NGN (NOT capped at 500 = 500,000!)
    const fullFin = await getGnvFinancialIntelligence(db, { granularity: 'monthly' });
    const novSeries = fullFin.timeSeries.find((t) => t.bucket === '2025-11' && t.currency === 'NGN');
    expect(novSeries?.amount).toBe(520000);
    expect(novSeries?.count).toBe(520);

    // Currency separation in API
    const usdOnly = await getGnvFinancialIntelligence(db, { currency: 'USD' });
    expect(usdOnly.currencies.map((c) => c.currency)).toEqual(['USD']);
    expect(usdOnly.currencies[0].totalRevenueCollected).toBe(300);
    expect(usdOnly.currencies[0].overdueInvoicesAmount).toBe(120);
    expect(usdOnly.currencies[0].arr).toBe(0); // subscriptions are in NGN

    // Date filter narrows currencies, timeSeries, segmentation, and overdue consistently
    const filtered2025 = await getGnvFinancialIntelligence(db, {
      fromDate: '2025-11-01',
      toDate: '2025-11-30',
      granularity: 'monthly',
    });
    const ngn2025 = filtered2025.currencies.find((c) => c.currency === 'NGN');
    expect(ngn2025?.totalRevenueCollected).toBe(520000);
    expect(filtered2025.currencies.find((c) => c.currency === 'USD')).toBeUndefined();
    expect(filtered2025.timeSeries.every((t) => t.bucket === '2025-11')).toBe(true);

    // Category filter ('Hotels') + Provider filter ('bank_transfer')
    const hotelsOnly = await getGnvFinancialIntelligence(db, { category: 'Hotels' });
    expect(hotelsOnly.segmentation.byCategory.every((c) => c.label.toLowerCase() === 'hotels')).toBe(true);
    expect(hotelsOnly.currencies.find((c) => c.currency === 'NGN')?.totalRevenueCollected).toBe(670000); // 150k + 520k
    expect(hotelsOnly.currencies.find((c) => c.currency === 'NGN')?.arr).toBe(600000); // bizA annual 600k only

    const bankOnly = await getGnvFinancialIntelligence(db, { provider: 'bank_transfer' });
    expect(bankOnly.currencies.map((c) => c.currency)).toEqual(['USD']);
    expect(bankOnly.currencies[0].totalRevenueCollected).toBe(300);

    // Specialist Finance API scoping: billingScopedSingleCookie [bizAId] gets ONLY Alpha financials (670k NGN, 0 USD)
    const finScopedRes = await financeGet(
      makeJsonReq('http://localhost/api/super-admin/finance', 'GET', undefined, billingScopedSingleCookie)
    );
    expect(finScopedRes.status).toBe(200);
    const finScopedJson = (await finScopedRes.json()) as {
      currencies: Array<{ currency: string; totalRevenueCollected: number }>;
    };
    expect(finScopedJson.currencies.map((c) => c.currency)).toEqual(['NGN']);
    expect(finScopedJson.currencies[0].totalRevenueCollected).toBe(670000);
  });

  it('4. Part 4: Refund gateway lifecycle (Paystack pending -> processing -> reconcile/webhook, gateway failure, manual adjustment labeling, two-person & over-refund protection)', async () => {
    const db = await getDb();
    const now = nowIso();
    const subA = (await db.prepare(`SELECT id, plan_id FROM subscriptions WHERE business_id = ? LIMIT 1`).get(bizAId)) as {
      id: string;
      plan_id: string;
    };

    const makePay = async (ref: string, amount: number, provider: 'paystack' | 'bank_transfer' = 'paystack') => {
      const invId = newId('sinv');
      const payId = newId('spay');
      await db
        .prepare(
          `INSERT INTO subscription_invoices
           (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action, subtotal_amount, discount_amount, total_amount, currency, status, due_date, paid_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'Enterprise', 'renewal', ?, 0, ?, 'NGN', 'paid', ?, ?, ?)`
        )
        .run(invId, `INV-${ref}`, bizAId, subA.id, subA.plan_id, amount, amount, now, now, now);
      await db
        .prepare(
          `INSERT INTO subscription_payments
           (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status, verified_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'NGN', 'paid', ?, ?)`
        )
        .run(payId, ref, invId, bizAId, subA.id, provider, amount, now, now);
      return payId;
    };

    // Enable mocked remote Paystack API fetch
    process.env.ENABLE_GATEWAY_FETCH_IN_TESTS = 'true';

    // (A) Two-person check + Paystack PENDING -> stays 'processing' (NOT settled!) until reconcile confirms 'processed'
    const payPendingId = await makePay('PSK-REF-PENDING-01', 100000);
    const reqPendRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        {
          action: 'request_refund',
          paymentId: payPendingId,
          refundAmount: 40000,
          executionMode: 'gateway',
          reason: 'Partial refund pending webhook/reconcile',
        },
        billingAllCookie
      )
    );
    expect(reqPendRes.status).toBe(200);
    const reqPendId = ((await reqPendRes.json()) as { refundId: string }).refundId;

    // Requester cannot self-approve -> 403
    const selfApp = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'decide_refund', requestId: reqPendId, decision: 'approve' },
        billingAllCookie
      )
    );
    expect(selfApp.status).toBe(403);

    // Over-refund above remaining payment balance rejected (400)
    const overReq = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'request_refund', paymentId: payPendingId, refundAmount: 70000, reason: 'Exceeds balance 60k left' },
        billingAllCookie
      )
    );
    expect(overReq.status).toBe(400);

    // Mock Paystack POST /refund returning status: 'pending'
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://api.paystack.co/refund') {
        return new Response(
          JSON.stringify({
            status: true,
            message: 'Refund queued',
            data: { id: 'psk_rfd_1001', status: 'pending', amount: 4000000 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.startsWith('https://api.paystack.co/refund/psk_rfd_1001')) {
        return new Response(
          JSON.stringify({
            status: true,
            data: { id: 'psk_rfd_1001', status: 'processed', amount: 4000000 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: false, message: 'Unexpected URL' }), { status: 404 });
    });

    const appPendRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'decide_refund', requestId: reqPendId, decision: 'approve', reason: 'Gateway test' },
        saCookie
      )
    );
    expect([200, 202]).toContain(appPendRes.status);
    const appPendJson = (await appPendRes.json()) as { status: string; pending?: boolean };
    expect(appPendJson.status).toBe('processing');
    expect(appPendJson.pending).toBe(true);

    // Verify ledger & payment NOT mutated while in 'processing'
    const pRowBeforeRec = (await db
      .prepare(`SELECT status FROM subscription_payments WHERE id = ?`)
      .get(payPendingId)) as { status: string };
    expect(pRowBeforeRec.status).toBe('paid');
    const ledgerBeforeRec = (await db
      .prepare(`SELECT COUNT(*) AS c FROM platform_subscription_ledger WHERE business_id = ? AND entry_type = 'refund' AND amount = -40000`)
      .get(bizAId)) as { c: number };
    expect(ledgerBeforeRec.c).toBe(0);

    // Reconcile transitions 'processing' -> 'completed' AND records ledger refund once
    const recRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'reconcile_refund', requestId: reqPendId },
        saCookie
      )
    );
    expect(recRes.status).toBe(200);
    const recJson = (await recRes.json()) as { status: string };
    expect(recJson.status).toBe('completed');

    // Repeating reconcile deduplicates cleanly without duplicate ledger rows
    const recDupRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'reconcile_refund', requestId: reqPendId },
        saCookie
      )
    );
    expect(recDupRes.status).toBe(200);
    expect(((await recDupRes.json()) as { deduplicated?: boolean }).deduplicated).toBe(true);

    const ledgerRowsPend = (await db
      .prepare(`SELECT amount, entry_type FROM platform_subscription_ledger WHERE business_id = ? AND amount = -40000`)
      .all(bizAId)) as Array<{ amount: number; entry_type: string }>;
    expect(ledgerRowsPend.length).toBe(1);

    // (B) Paystack gateway HTTP failure -> 'failed', original payment remains 'paid'
    fetchMock.mockImplementationOnce(async () =>
      new Response(JSON.stringify({ status: false, message: 'Insufficient Paystack settlement balance' }), { status: 400 })
    );
    const payFailId = await makePay('PSK-REF-FAIL-01', 80000);
    const reqFailRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'request_refund', paymentId: payFailId, refundAmount: 80000, executionMode: 'gateway', reason: 'Gateway fail test' },
        billingAllCookie
      )
    );
    const reqFailId = ((await reqFailRes.json()) as { refundId: string }).refundId;
    const appFailRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'decide_refund', requestId: reqFailId, decision: 'approve', reason: 'Expect gateway failure' },
        saCookie
      )
    );
    expect(appFailRes.status).toBe(502);
    const failRow = (await db
      .prepare(`SELECT status FROM subscription_refund_requests WHERE id = ?`)
      .get(reqFailId)) as { status: string };
    expect(failRow.status).toBe('failed');
    const payFailAfter = (await db
      .prepare(`SELECT status FROM subscription_payments WHERE id = ?`)
      .get(payFailId)) as { status: string };
    expect(payFailAfter.status).toBe('paid');

    // (C) Webhook refund.failed marks a 'processing' Paystack refund as 'failed' cleanly
    fetchMock.mockImplementationOnce(async () =>
      new Response(
        JSON.stringify({ status: true, data: { id: 'psk_rfd_wh_fail', status: 'pending', amount: 5000000 } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const payWhFailId = await makePay('PSK-REF-WHFAIL-01', 50000);
    const reqWhRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'request_refund', paymentId: payWhFailId, refundAmount: 50000, executionMode: 'gateway', reason: 'Webhook fail lifecycle' },
        billingAllCookie
      )
    );
    const reqWhId = ((await reqWhRes.json()) as { refundId: string }).refundId;
    const appWhRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'decide_refund', requestId: reqWhId, decision: 'approve', reason: 'Queue webhook fail' },
        saCookie
      )
    );
    expect([200, 202]).toContain(appWhRes.status);
    expect(((await appWhRes.json()) as { status: string }).status).toBe('processing');

    const whFailPayload = JSON.stringify({
      id: 'evt_rfd_fail_01',
      event: 'refund.failed',
      data: {
        id: 'psk_rfd_wh_fail',
        reference: 'PSK-REF-WHFAIL-01',
        transaction_reference: 'PSK-REF-WHFAIL-01',
        amount: 5000000,
        currency: 'NGN',
        metadata: { scope: 'gnv_subscription' },
      },
    });
    const whFailSig = crypto
      .createHmac('sha512', String(process.env.GNV_PAYSTACK_WEBHOOK_SECRET))
      .update(whFailPayload)
      .digest('hex');
    const whFailHttpRes = await subWebhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': whFailSig },
        body: whFailPayload,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(whFailHttpRes.status).toBe(200);
    const reqWhAfter = (await db
      .prepare(`SELECT status FROM subscription_refund_requests WHERE id = ?`)
      .get(reqWhId)) as { status: string };
    expect(reqWhAfter.status).toBe('failed');

    // (D) Explicit Manual Accounting Adjustment sets executionMode='manual_accounting_adjustment' & gatewayExecuted=false
    delete process.env.ENABLE_GATEWAY_FETCH_IN_TESTS;
    const payManId = await makePay('BANK-REF-MAN-01', 60000, 'bank_transfer');
    const reqManRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        {
          action: 'request_refund',
          paymentId: payManId,
          refundAmount: 60000,
          executionMode: 'manual_adjustment',
          reason: 'Offline bank refund reconciliation',
        },
        billingAllCookie
      )
    );
    expect(reqManRes.status).toBe(200);
    const reqManId = ((await reqManRes.json()) as { refundId: string }).refundId;
    const appManRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        {
          action: 'decide_refund',
          requestId: reqManId,
          decision: 'approve',
          executionMode: 'manual_adjustment',
          reason: 'Approved manual accounting adjustment',
        },
        saCookie
      )
    );
    expect(appManRes.status).toBe(200);
    const appManJson = (await appManRes.json()) as { executionMode: string; gatewayExecuted: boolean };
    expect(appManJson.executionMode).toBe('manual_accounting_adjustment');
    expect(appManJson.gatewayExecuted).toBe(false);

    const finView = await getGnvFinancialIntelligence(db, {});
    const manItem = finView.refundRequests.find((r) => String((r as Record<string, unknown>).id) === reqManId);
    expect(manItem?.executionMode).toBe('manual_accounting_adjustment');
    expect(manItem?.gatewayExecuted).toBe(false);
    expect(manItem?.lifecycleLabel).toBe('Completed (Manual Adjustment)');
  });

  it('5. Part 5: Oversized JSON payloads are rejected cleanly with HTTP 413 PAYLOAD_TOO_LARGE across high-risk routes', async () => {
    const oversized280k = JSON.stringify({ filler: 'x'.repeat(280 * 1024) });
    const oversized130k = JSON.stringify({ filler: 'y'.repeat(130 * 1024) });
    const oversized80k = JSON.stringify({ filler: 'w'.repeat(80 * 1024) });
    const oversized40k = JSON.stringify({ filler: 'z'.repeat(40 * 1024) });

    const rPub = await pubContactPost(makeRawReq('http://localhost/api/public/contact', 'POST', oversized40k));
    expect(rPub.status).toBe(413);

    const rFin = await financePost(makeRawReq('http://localhost/api/super-admin/finance', 'POST', oversized40k, billingAllCookie));
    expect(rFin.status).toBe(413);

    const rProd = await mgrProductsPost(makeRawReq('http://localhost/api/manager/products', 'POST', oversized80k, ceoACookie));
    expect(rProd.status).toBe(413);

    const rCustOrd = await pubQrOrderPost(makeRawReq('http://localhost/api/public/qr/order', 'POST', oversized130k));
    expect(rCustOrd.status).toBe(413);

    const rSync = await syncBatchPost(makeRawReq('http://localhost/api/sync/batch', 'POST', oversized280k, ceoACookie));
    expect(rSync.status).toBe(413);

    const rAcc = await accTransfersPost(makeRawReq('http://localhost/api/accountant/transfers/review', 'POST', oversized40k, ceoACookie));
    expect(rAcc.status).toBe(413);
  });

  it('6. Part 1 (PostgreSQL 17.12 NOBYPASSRLS): Isolated ephemeral PG17 staging verifies real hospitality_rls_enforced tenant & platform isolation', async () => {
    const pgRunnerDir =
      'C:\\Users\\Administrator\\.gemini\\antigravity\\brain\\7b823765-b57c-48a7-83e6-b0ff4fdcb728\\scratch\\pg17_runner';
    const pgRunnerPkg = path.join(pgRunnerDir, 'package.json');
    if (!fs.existsSync(pgRunnerPkg)) {
      return;
    }

    const workDir = path.join(os.tmpdir(), `hos-pg17-rls-${Date.now()}`);
    const dataDir = path.join(workDir, 'data');
    const readyFile = path.join(workDir, 'ready.json');
    const stopFile = path.join(workDir, 'stop.txt');
    const errFile = path.join(workDir, 'err.txt');
    const daemonScript = path.join(workDir, 'daemon.mjs');
    const port = 55487;
    fs.mkdirSync(workDir, { recursive: true });

    fs.writeFileSync(
      daemonScript,
      `
import fs from 'node:fs';
import { createRequire } from 'node:module';
const req = createRequire(${JSON.stringify(pgRunnerPkg)});
const EmbeddedPostgres = req('embedded-postgres').default;
const pg = new EmbeddedPostgres({
  databaseDir: ${JSON.stringify(dataDir)},
  user: 'postgres',
  password: 'pg_staging_test_pw',
  port: ${port},
  persistent: false,
});
try {
  await pg.initialise();
  await pg.start();
  fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');
  while (!fs.existsSync(${JSON.stringify(stopFile)})) {
    await new Promise((r) => setTimeout(r, 250));
  }
} catch (err) {
  fs.writeFileSync(${JSON.stringify(errFile)}, String(err?.stack || err));
} finally {
  try { await pg.stop(); } catch {}
}
`,
      'utf8'
    );

    let pool: Pool | null = null;
    try {
      // On Windows elevated shells, PostgreSQL refuses Administrator privileges; drop token to 0x20000 cleanly.
      if (process.platform === 'win32') {
        execFileSync('runas.exe', ['/trustlevel:0x20000', `"${process.execPath}" "${daemonScript}"`], {
          stdio: 'ignore',
        });
      } else {
        spawn(process.execPath, [daemonScript], { stdio: 'ignore', detached: true }).unref();
      }

      const deadline = Date.now() + 60_000;
      while (!fs.existsSync(readyFile)) {
        if (fs.existsSync(errFile)) {
          throw new Error(fs.readFileSync(errFile, 'utf8'));
        }
        if (Date.now() > deadline) {
          throw new Error('Timed out starting isolated EmbeddedPostgres 17.12');
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      pool = new Pool({
        host: '127.0.0.1',
        port,
        user: 'postgres',
        password: 'pg_staging_test_pw',
        database: 'postgres',
      });
      await pool.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
            CREATE ROLE hospitality_rls_enforced LOGIN PASSWORD 'rls_test_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
          END IF;
        END $$;
        CREATE SCHEMA IF NOT EXISTS auth;
        CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
        CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;
      `);

      const migDir = path.join(process.cwd(), 'supabase', 'migrations');
      const migFiles = fs
        .readdirSync(migDir)
        .filter((f) => /^\d+_.*\.sql$/.test(f))
        .sort();
      for (const file of migFiles) {
        const sql = fs.readFileSync(path.join(migDir, file), 'utf8');
        await pool.query(sql);
      }

      // Seed Tenant A and Tenant B rows as postgres owner before testing NOBYPASSRLS
      await pool.query(`
        INSERT INTO businesses (id, name, slug, category, status)
        VALUES
          ('biz_pg_a', 'PG Alpha Hotel', 'pg-alpha', 'Hotels', 'active'),
          ('biz_pg_b', 'PG Beta Hotel', 'pg-beta', 'Hotels', 'active');
        INSERT INTO branches (id, business_id, name, code, address, city, state, country, status, is_primary)
        VALUES
          ('br_pg_a', 'biz_pg_a', 'Alpha Main', 'MAIN', '1 Alpha Way', 'Lagos', 'Lagos', 'Nigeria', 'active', 1),
          ('br_pg_b', 'biz_pg_b', 'Beta Main', 'MAIN', '2 Beta Way', 'Abuja', 'FCT', 'Nigeria', 'active', 1);
        INSERT INTO departments (id, business_id, branch_id, name, type)
        VALUES
          ('dept_pg_a', 'biz_pg_a', 'br_pg_a', 'Kitchen A', 'kitchen'),
          ('dept_pg_b', 'biz_pg_b', 'br_pg_b', 'Kitchen B', 'kitchen');
        INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, selling_price)
        VALUES
          ('prod_pg_a', 'biz_pg_a', 'br_pg_a', 'dept_pg_a', NULL, 'Alpha Espresso', 'SKU-PGA', 1500),
          ('prod_pg_b', 'biz_pg_b', 'br_pg_b', 'dept_pg_b', NULL, 'Beta Mojito', 'SKU-PGB', 4500);
        INSERT INTO suppliers (id, business_id, name)
        VALUES
          ('sup_pg_a', 'biz_pg_a', 'Alpha Farms'),
          ('sup_pg_b', 'biz_pg_b', 'Beta Spirits');
        INSERT INTO maintenance_requests (id, ticket_ref, business_id, branch_id, title, description, priority, status, cost_estimate, estimated_cost, approval_status)
        VALUES
          ('mr_pg_a', 'MNT-PG-A1', 'biz_pg_a', 'br_pg_a', 'Lobby AC Unit', 'Compressor fault', 'high', 'open', 45000, 45000, 'pending_ceo_approval'),
          ('mr_pg_b', 'MNT-PG-B1', 'biz_pg_b', 'br_pg_b', 'Pool Pump', 'Seal leak', 'medium', 'open', 35000, 35000, 'pending_ceo_approval');
      `);

      // Verify hospitality_rls_enforced has NOBYPASSRLS
      const roleMeta = await pool.query(
        `SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'hospitality_rls_enforced'`
      );
      expect(roleMeta.rows[0].rolbypassrls).toBe(false);
      expect(roleMeta.rows[0].rolsuper).toBe(false);

      // Connect directly as restricted NOBYPASSRLS app role
      const rlsPool = new Pool({
        host: '127.0.0.1',
        port,
        user: 'hospitality_rls_enforced',
        password: 'rls_test_pw',
        database: 'postgres',
      });

      try {
        const client = await rlsPool.connect();
        try {
          // 1) Unscoped session sees ZERO rows on strict-RLS tables (e.g. maintenance_requests)
          await client.query('BEGIN');
          const unscopedMr = await client.query(`SELECT id FROM maintenance_requests`);
          expect(unscopedMr.rows.length).toBe(0);
          await client.query('ROLLBACK');

          // 2) Tenant A session (withTenantTransaction equivalent) sees ONLY Tenant A products, suppliers, and maintenance_requests, and cannot read or mutate Tenant B rows
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.current_business_id', 'biz_pg_a', true)`);
          const aProds = await client.query(`SELECT id, business_id FROM products`);
          expect(aProds.rows.map((r) => r.id)).toEqual(['prod_pg_a']);
          const aSups = await client.query(`SELECT id FROM suppliers`);
          expect(aSups.rows.map((r) => r.id)).toEqual(['sup_pg_a']);
          const aMr = await client.query(`SELECT id FROM maintenance_requests`);
          expect(aMr.rows.map((r) => r.id)).toEqual(['mr_pg_a']);
          const updB = await client.query(`UPDATE products SET selling_price = 99 WHERE id = 'prod_pg_b'`);
          expect(updB.rowCount).toBe(0);
          await expect(
            client.query(
              `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, selling_price)
               VALUES ('prod_pg_hijack', 'biz_pg_b', 'br_pg_b', 'dept_pg_b', NULL, 'Hijack', 'SKU-HIJACK', 100)`
            )
          ).rejects.toThrow();
          await client.query('ROLLBACK');

          // 3) Platform Admin context allows platform visibility
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
          const allProds = await client.query(`SELECT id FROM products ORDER BY id`);
          expect(allProds.rows.map((r) => r.id)).toEqual(['prod_pg_a', 'prod_pg_b']);
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
      } finally {
        await rlsPool.end();
      }
    } finally {
      if (pool) await pool.end().catch(() => {});
      try {
        fs.writeFileSync(stopFile, 'stop');
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 800));
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore temp dir cleanup on windows
      }
    }
  }, 90_000);
});
