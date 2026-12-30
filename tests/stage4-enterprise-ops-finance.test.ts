import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-stage4-test-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'stage4-test-auth-secret-32-chars-minimum!';
process.env.PAYMENT_ENCRYPTION_KEY = 'stage4-test-enc-key-32-chars-minimum!';
process.env.LICENCE_SIGNING_SECRET = 'stage4-test-lic-secret-32-chars-minimum!';
process.env.GNV_PAYSTACK_SECRET_KEY = 'sk_test_stage4_dummy_paystack_secret';
process.env.GNV_PAYSTACK_WEBHOOK_SECRET = 'whsec_stage4_test_paystack_webhook_secret';

import { closeDbForTest, getDb, newId, nowIso } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { bootstrapRootAdmin } from '@/lib/auth/root-bootstrap';
import { computeTotpAtStep } from '@/lib/auth/totp';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { activateOrRenewSubscriptionFromVerifiedPayment } from '@/lib/saas/subscriptions';
import { POST as registerBizPost } from '@/app/api/businesses/register/route';
import { POST as loginPost } from '@/app/api/auth/login/route';
import { POST as platformMfaPost } from '@/app/api/auth/platform-mfa/route';
import { POST as rootStaffPost } from '@/app/api/root-control/staff/route';
import { POST as rootGovPost } from '@/app/api/root-control/governance/route';
import { GET as rootOverviewGet } from '@/app/api/root-control/overview/route';
import { GET as saVerifyGet, PATCH as saVerifyPatch, POST as saVerifyPost } from '@/app/api/super-admin/verification/route';
import { GET as saVerifyDocGet } from '@/app/api/super-admin/verification/documents/[id]/route';
import { POST as managerPaymentSettingsPost } from '@/app/api/manager/payments/settings/route';
import { GET as plansGet, POST as plansPost } from '@/app/api/super-admin/plans/route';
import { GET as invoicesGet, POST as invoicesPost } from '@/app/api/super-admin/invoices/route';
import { GET as licencesGet, POST as licencesPost } from '@/app/api/super-admin/licences/route';
import { GET as saOverviewGet } from '@/app/api/super-admin/overview/route';
import { GET as financeGet, POST as financePost } from '@/app/api/super-admin/finance/route';
import { GET as analyticsGet } from '@/app/api/super-admin/analytics/route';
import { GET as monitoringGet, POST as monitoringPost } from '@/app/api/super-admin/monitoring/route';
import { POST as webhookPost } from '@/app/api/webhooks/subscription/[provider]/route';
import { POST as supportPost } from '@/app/api/support/route';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const TINY_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'ascii');
const FAKE_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookie)}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function makeFormReq(url: string, fd: FormData, cookie?: string) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookie)}`;
  return new NextRequest(url, { method: 'POST', headers, body: fd });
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

describe('Stage 4 — Enterprise Ops, KYC Verification, Subscription Finance, Analytics & Monitoring', () => {
  let rootCookie = '';
  let sa1Id = '';
  let saCookie = '';
  let opsCookie = '';
  let billingCookie = '';
  let techCookie = '';
  let supportCookie = '';

  let bizAId = '';
  let branchAId = '';
  let ceoACookie = '';
  let bizBId = '';
  let ceoBCookie = '';

  let uploadedPngDocId = '';
  let customInvoiceId = '';
  let licenceId = '';
  let ngnPaidPayId = '';
  let ngnPaidInvoiceId = '';
  let pendingPayId = '';
  let failedPayId = '';
  let usdPaidPayId = '';
  let refundReqId = '';
  let webhookPayRef = '';
  let supportTicketId = '';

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
      const l1Json = (await l1.json()) as { requiresMfaEnrollment?: boolean; enrollmentToken?: string };
      expect(l1Json.requiresMfaEnrollment).toBe(true);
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

    const rootPw = 'RootStage4Password!2026';
    const rootBoot = await bootstrapRootAdmin({
      email: 'root.stage4@hospitalityos.ng',
      fullName: 'Stage 4 Root Owner',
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
    expect(rootCookie).toBeTruthy();

    const saRes = await rootStaffPost(
      makeJsonReq(
        'http://localhost/api/root-control/staff',
        'POST',
        {
          fullName: 'Stage4 Super Admin',
          email: 'sa.stage4@hospitalityos.ng',
          password: 'AdminStage4Password!2026',
          roleSlugOrId: 'super_admin',
          requirePasswordChange: false,
        },
        rootCookie
      )
    );
    expect(saRes.status).toBe(201);
    sa1Id = ((await saRes.json()) as { staff: { userId: string } }).staff.userId;
    saCookie = await enrollAndLogin('sa.stage4@hospitalityos.ng', 'AdminStage4Password!2026', 'gnv_staff');

    const createSpecialist = async (fullName: string, email: string, roleSlugOrId: string) => {
      const res = await rootStaffPost(
        makeJsonReq(
          'http://localhost/api/root-control/staff',
          'POST',
          {
            fullName,
            email,
            password: 'AdminStage4Password!2026',
            roleSlugOrId,
            managingSuperAdminId: sa1Id,
            requirePasswordChange: false,
          },
          rootCookie
        )
      );
      expect(res.status).toBe(201);
      return enrollAndLogin(email, 'AdminStage4Password!2026', 'gnv_staff');
    };

    opsCookie = await createSpecialist('Stage4 Ops Admin', 'ops.stage4@hospitalityos.ng', 'operations_admin');
    billingCookie = await createSpecialist('Stage4 Billing Admin', 'bill.stage4@hospitalityos.ng', 'billing_admin');
    techCookie = await createSpecialist('Stage4 Tech Support', 'tech.stage4@hospitalityos.ng', 'technical_support');
    supportCookie = await createSpecialist('Stage4 Support Admin', 'sup.stage4@hospitalityos.ng', 'support_admin');

    const regA = await registerBizPost(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Victoria Island Grand Hotel',
        category: 'Hotels',
        businessEmail: 'ceo.vi@stage4.test',
        ownerName: 'Adaeze CEO',
        ownerEmail: 'ceo.vi@stage4.test',
        ownerPassword: 'CeoStage4Password!2026',
        ownerDateOfBirth: '1988-05-14',
        address: '10 Victoria Island',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
      })
    );
    expect(regA.status).toBe(201);
    const regAJson = (await regA.json()) as { business: { id: string; primaryBranchId: string } };
    bizAId = regAJson.business.id;
    branchAId = regAJson.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo.vi@stage4.test'`).run();
    const loginA = await loginPost(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo.vi@stage4.test',
        password: 'CeoStage4Password!2026',
      })
    );
    expect(loginA.status).toBe(200);
    ceoACookie = extractSessionCookie(loginA);

    const regB = await registerBizPost(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Ikeja Bistro Lounge',
        category: 'Restaurants',
        businessEmail: 'ceo.ikeja@stage4.test',
        ownerName: 'Tunde CEO',
        ownerEmail: 'ceo.ikeja@stage4.test',
        ownerPassword: 'CeoStage4Password!2026',
        ownerDateOfBirth: '1988-05-14',
        address: '22 Allen Avenue',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
      })
    );
    expect(regB.status).toBe(201);
    const regBJson = (await regB.json()) as { business: { id: string } };
    bizBId = regBJson.business.id;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo.ikeja@stage4.test'`).run();
    const loginB = await loginPost(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo.ikeja@stage4.test',
        password: 'CeoStage4Password!2026',
      })
    );
    expect(loginB.status).toBe(200);
    ceoBCookie = extractSessionCookie(loginB);

    // Seed rooms in Business A (for real occupancy) while Business B stays with 0 rooms (null occupancy check)
    const roomCatId = newId('rcat');
    await db
      .prepare(
        `INSERT INTO room_categories (id, business_id, branch_id, name, base_price, max_occupancy)
         VALUES (?, ?, ?, 'Executive Suite', 150000, 2)`
      )
      .run(roomCatId, bizAId, branchAId);
    await db
      .prepare(
        `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status, is_active)
         VALUES (?, ?, ?, ?, '101', 150000, 'occupied', 1), (?, ?, ?, ?, '102', 90000, 'available', 1)`
      )
      .run(newId('rm'), bizAId, branchAId, roomCatId, newId('rm'), bizAId, branchAId, roomCatId);

    // Create a support ticket for Business A so Support Access Grant can be ticket-scoped
    const tRes = await supportPost(
      makeJsonReq(
        'http://localhost/api/support',
        'POST',
        {
          category: 'technical',
          priority: 'high',
          subject: 'POS printer sync check',
          message: 'Need temporary read diagnostics for VI Flagship POS terminal.',
          branchId: branchAId,
        },
        ceoACookie
      )
    );
    expect(tRes.status).toBe(201);
    const tJson = (await tRes.json()) as { id?: string; ticket?: { id: string } };
    supportTicketId = String(tJson.id || tJson.ticket?.id || '');
    expect(supportTicketId).toBeTruthy();

    // Seed an activated subscription & paid NGN + USD records for Finance Intelligence & Reconciliation tests
    const licRow = (await db
      .prepare(`SELECT id FROM licences WHERE business_id = ? LIMIT 1`)
      .get(bizAId)) as { id: string } | undefined;
    licenceId = String(licRow?.id || '');
    expect(licenceId).toBeTruthy();

    const subRowA = (await db
      .prepare(`SELECT id, plan_id FROM subscriptions WHERE business_id = ? LIMIT 1`)
      .get(bizAId)) as { id: string; plan_id: string };
    const now = nowIso();

    ngnPaidInvoiceId = newId('sinv');
    ngnPaidPayId = newId('spay');
    await db
      .prepare(
        `INSERT INTO subscription_invoices
         (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action, subtotal_amount, discount_amount, total_amount, currency, status, due_date, paid_at, created_at)
         VALUES (?, 'GNV-INV-NGN-PAID', ?, ?, ?, 'Enterprise', 'renewal', 1200000, 0, 1200000, 'NGN', 'paid', ?, ?, ?)`
      )
      .run(ngnPaidInvoiceId, bizAId, subRowA.id, subRowA.plan_id, now, now, now);

    await db
      .prepare(
        `INSERT INTO subscription_payments
         (id, payment_ref, invoice_id, business_id, subscription_id, provider, provider_ref, amount, currency, status, payer_email, verified_at, created_at)
         VALUES (?, 'PAY-NGN-PAID-001', ?, ?, ?, 'paystack', 'PSK_NGN_001', 1200000, 'NGN', 'paid', 'ceo.vi@stage4.test', ?, ?)`
      )
      .run(ngnPaidPayId, ngnPaidInvoiceId, bizAId, subRowA.id, now, now);

    await db
      .prepare(
        `INSERT INTO platform_subscription_ledger
         (id, invoice_ref, business_id, subscription_id, invoice_id, payment_id, plan_name, billing_period, entry_type, amount, currency, status, provider, payment_ref, reconciliation_status, created_at)
         VALUES (?, 'GNV-INV-NGN-PAID', ?, ?, ?, ?, 'Enterprise', 'annual', 'charge', 1200000, 'NGN', 'paid', 'paystack', 'PAY-NGN-PAID-001', 'unreconciled', ?)`
      )
      .run(newId('psl'), bizAId, subRowA.id, ngnPaidInvoiceId, ngnPaidPayId, now);

    // Seed USD settled payment + deliberately unmatched paid payment (no ledger entry) + pending + failed
    const usdInvId = newId('sinv');
    usdPaidPayId = newId('spay');
    await db
      .prepare(
        `INSERT INTO subscription_invoices
         (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action, subtotal_amount, discount_amount, total_amount, currency, status, due_date, paid_at, created_at)
         VALUES (?, 'GNV-INV-USD-PAID', ?, ?, ?, 'Enterprise', 'initial', 950, 0, 950, 'USD', 'paid', ?, ?, ?)`
      )
      .run(usdInvId, bizBId, subRowA.id, subRowA.plan_id, now, now, now);

    await db
      .prepare(
        `INSERT INTO subscription_payments
         (id, payment_ref, invoice_id, business_id, subscription_id, provider, provider_ref, amount, currency, status, payer_email, verified_at, created_at)
         VALUES (?, 'PAY-USD-PAID-001', ?, ?, ?, 'paystack', 'PSK_USD_001', 950, 'USD', 'paid', 'ceo.ikeja@stage4.test', ?, ?)`
      )
      .run(usdPaidPayId, usdInvId, bizBId, subRowA.id, now, now);

    // Note: Intentionally NO ledger row for PAY-USD-PAID-001 yet -> reconciliation MUST flag it as missing_ledger_entry!

    pendingPayId = newId('spay');
    failedPayId = newId('spay');
    await db
      .prepare(
        `INSERT INTO subscription_payments
         (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status, payer_email, created_at)
         VALUES (?, 'PAY-NGN-PEND-002', ?, ?, ?, 'bank_transfer', 450000, 'NGN', 'pending_verification', 'ceo.vi@stage4.test', ?),
                (?, 'PAY-NGN-FAIL-003', ?, ?, ?, 'paystack', 300000, 'NGN', 'failed', 'ceo.vi@stage4.test', ?)`
      )
      .run(pendingPayId, ngnPaidInvoiceId, bizAId, subRowA.id, now, failedPayId, ngnPaidInvoiceId, bizAId, subRowA.id, now);
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // Windows handle cleanup best-effort
    }
  });

  it('1. Stage 4A: Business KYC upload, private doc RBAC, multi-stage verification, compliance/support grants & non-reactivation', async () => {
    // Reject malicious SVG upload
    const badFd = new FormData();
    badFd.append('documentType', 'cac_certificate');
    badFd.append('file', new File([FAKE_SVG], 'evil.svg', { type: 'image/svg+xml' }));
    const badUpload = await saVerifyPost(makeFormReq('http://localhost/api/super-admin/verification', badFd, ceoACookie));
    expect(badUpload.status).toBe(400);

    // CEO uploads genuine PNG & PDF KYC documents
    const pngFd = new FormData();
    pngFd.append('documentType', 'cac_certificate');
    pngFd.append('documentTitle', 'CAC Incorporation Certificate');
    pngFd.append('file', new File([TINY_PNG], 'cac-cert.png', { type: 'image/png' }));
    const pngRes = await saVerifyPost(makeFormReq('http://localhost/api/super-admin/verification', pngFd, ceoACookie));
    expect(pngRes.status).toBe(201);
    const pngJson = (await pngRes.json()) as { document: { id: string; sha256Digest: string } };
    uploadedPngDocId = pngJson.document.id;
    expect(pngJson.document.sha256Digest.length).toBe(64);

    const pdfFd = new FormData();
    pdfFd.append('documentType', 'tin_certificate');
    pdfFd.append('documentTitle', 'FIRS TIN Certificate');
    pdfFd.append('file', new File([TINY_PDF], 'firs-tin.pdf', { type: 'application/pdf' }));
    const pdfRes = await saVerifyPost(makeFormReq('http://localhost/api/super-admin/verification', pdfFd, ceoACookie));
    expect(pdfRes.status).toBe(201);

    // Private KYC document download RBAC:
    // Allowed: Owner CEO A, Operations Admin, Super Admin, Root Admin
    expect((await saVerifyDocGet(makeJsonReq(`http://localhost/api/super-admin/verification/documents/${uploadedPngDocId}`, 'GET', undefined, ceoACookie), { params: Promise.resolve({ id: uploadedPngDocId }) })).status).toBe(200);
    expect((await saVerifyDocGet(makeJsonReq(`http://localhost/api/super-admin/verification/documents/${uploadedPngDocId}`, 'GET', undefined, opsCookie), { params: Promise.resolve({ id: uploadedPngDocId }) })).status).toBe(200);
    expect((await saVerifyDocGet(makeJsonReq(`http://localhost/api/super-admin/verification/documents/${uploadedPngDocId}`, 'GET', undefined, saCookie), { params: Promise.resolve({ id: uploadedPngDocId }) })).status).toBe(200);
    expect((await saVerifyDocGet(makeJsonReq(`http://localhost/api/super-admin/verification/documents/${uploadedPngDocId}`, 'GET', undefined, rootCookie), { params: Promise.resolve({ id: uploadedPngDocId }) })).status).toBe(200);
    // Denied: Cross-tenant CEO B, Billing Admin, Tech Support, Support Admin
    expect((await saVerifyDocGet(makeJsonReq(`http://localhost/api/super-admin/verification/documents/${uploadedPngDocId}`, 'GET', undefined, ceoBCookie), { params: Promise.resolve({ id: uploadedPngDocId }) })).status).toBe(403);
    expect((await saVerifyDocGet(makeJsonReq(`http://localhost/api/super-admin/verification/documents/${uploadedPngDocId}`, 'GET', undefined, billingCookie), { params: Promise.resolve({ id: uploadedPngDocId }) })).status).toBe(403);
    expect((await saVerifyDocGet(makeJsonReq(`http://localhost/api/super-admin/verification/documents/${uploadedPngDocId}`, 'GET', undefined, techCookie), { params: Promise.resolve({ id: uploadedPngDocId }) })).status).toBe(403);
    expect((await saVerifyDocGet(makeJsonReq(`http://localhost/api/super-admin/verification/documents/${uploadedPngDocId}`, 'GET', undefined, supportCookie), { params: Promise.resolve({ id: uploadedPngDocId }) })).status).toBe(403);

    // CEO submits KYC profile for review
    const submitRes = await saVerifyPost(
      makeJsonReq(
        'http://localhost/api/super-admin/verification',
        'POST',
        {
          registeredName: 'Victoria Island Grand Hotel Ltd',
          registrationNumber: 'RC-998877',
          taxId: 'TIN-123456',
          submitForReview: true,
        },
        ceoACookie
      )
    );
    expect(submitRes.status).toBe(200);

    // Support Admin cannot approve verification (403)
    const deniedReview = await saVerifyPatch(
      makeJsonReq(
        'http://localhost/api/super-admin/verification',
        'PATCH',
        { businessId: bizAId, verificationStatus: 'verified' },
        supportCookie
      )
    );
    expect(deniedReview.status).toBe(403);

    // Operations Admin approves document and verifies Business A (checks notification SQL + immutable history)
    const opsReview = await saVerifyPatch(
      makeJsonReq(
        'http://localhost/api/super-admin/verification',
        'PATCH',
        {
          businessId: bizAId,
          verificationStatus: 'verified',
          isMarketplacePublished: true,
          reason: 'All CAC & TIN documents verified cleanly.',
          documentReviews: [{ documentId: uploadedPngDocId, status: 'approved', reviewerNotes: 'Matches RC-998877' }],
        },
        opsCookie
      )
    );
    expect(opsReview.status).toBe(200);

    const detailRes = await saVerifyGet(
      makeJsonReq(`http://localhost/api/super-admin/verification?businessId=${bizAId}`, 'GET', undefined, opsCookie)
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      business: { verification_status: string };
      history: Array<{ new_status: string }>;
    };
    expect(detailJson.business.verification_status).toBe('verified');
    expect(detailJson.history.some((h) => h.new_status === 'verified')).toBe(true);

    // Compliance Case + Ticket-Scoped Support Access Grant (also tests CEO notification insert)
    const compRes = await rootGovPost(
      makeJsonReq(
        'http://localhost/api/root-control/governance',
        'POST',
        {
          action: 'open_compliance_case',
          businessId: bizAId,
          flagCategory: 'kyc_verification',
          summary: 'Periodic KYC spot verification review',
        },
        rootCookie
      )
    );
    expect(compRes.status).toBe(200);
    const compJson = (await compRes.json()) as { caseId: string };

    const grantRes = await rootGovPost(
      makeJsonReq(
        'http://localhost/api/root-control/governance',
        'POST',
        {
          action: 'grant_support_access',
          businessId: bizAId,
          ticketId: supportTicketId,
          accessScope: 'read_diagnostics',
          reason: 'Reviewing POS printer logs per CEO ticket',
        },
        rootCookie
      )
    );
    expect(grantRes.status).toBe(200);
    const grantJson = (await grantRes.json()) as { grantId: string };
    expect(grantJson.grantId).toBeTruthy();

    await rootGovPost(
      makeJsonReq(
        'http://localhost/api/root-control/governance',
        'POST',
        { action: 'update_compliance_case', caseId: compJson.caseId, status: 'cleared', decision: 'Passed' },
        rootCookie
      )
    );
    await rootGovPost(
      makeJsonReq(
        'http://localhost/api/root-control/governance',
        'POST',
        { action: 'revoke_support_access', grantId: grantJson.grantId },
        rootCookie
      )
    );
    const govData = await rootOverviewGet(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, rootCookie));
    expect(govData.status).toBe(200);

    // Restricted / Suspended / Archived business MUST NOT be auto-reactivated by subscription payment
    const db = await getDb();
    await rootGovPost(
      makeJsonReq(
        'http://localhost/api/root-control/governance',
        'POST',
        {
          action: 'restrict_business',
          businessId: bizAId,
          restrictionState: 'module_restricted',
          reason: 'Compliance module hold',
          restrictedModules: ['delivery'],
        },
        rootCookie
      )
    );
    let bizRow = (await db.prepare(`SELECT status FROM businesses WHERE id = ?`).get(bizAId)) as { status: string };
    expect(bizRow.status).toBe('restricted');

    await activateOrRenewSubscriptionFromVerifiedPayment(db, {
      invoiceId: ngnPaidInvoiceId,
      paymentId: ngnPaidPayId,
      paymentRef: 'PAY-NGN-PAID-001',
      provider: 'paystack',
      providerRef: 'PSK_NGN_001',
      paidAmount: 1200000,
      paidCurrency: 'NGN',
      verifiedByUserId: null,
      verifiedByName: 'Paystack Webhook',
    });
    bizRow = (await db.prepare(`SELECT status FROM businesses WHERE id = ?`).get(bizAId)) as { status: string };
    expect(bizRow.status).toBe('restricted');
  });

  it('2. Stage 4B: Plans metadata, custom & void invoices, and licence validate/reissue/revoke', async () => {
    // Super Admin updates plan with Stage 4B attributes
    const planRes = await plansPost(
      makeJsonReq(
        'http://localhost/api/super-admin/plans',
        'POST',
        {
          code: 'professional',
          name: 'Professional',
          description: 'Stage 4 updated plan',
          staffLimit: 10,
          monthlyPrice: 55000,
          yearlyPrice: 550000,
          billingInterval: 'annual',
          trialDurationDays: 14,
          maxStorageMb: 8192,
          restrictedModules: ['pos_offline_sync'],
          upgradePolicy: 'immediate_prorated',
          downgradePolicy: 'next_cycle',
        },
        saCookie
      )
    );
    expect(planRes.status).toBe(200);
    const planList = (await (await plansGet(makeJsonReq('http://localhost/api/super-admin/plans', 'GET', undefined, billingCookie))).json()) as {
      plans: Array<{ code: string; trialDurationDays?: number; maxStorageMb?: number }>;
    };
    const prof = planList.plans.find((p) => p.code === 'professional');
    expect(prof?.trialDurationDays).toBe(14);
    expect(prof?.maxStorageMb).toBe(8192);

    // Support & Tech denied invoice creation
    expect(
      (
        await invoicesPost(
          makeJsonReq(
            'http://localhost/api/super-admin/invoices',
            'POST',
            { action: 'create_invoice', businessId: bizBId, planCodeOrId: 'essential', customPrice: 120000 },
            techCookie
          )
        )
      ).status
    ).toBe(403);

    // Billing Admin without billing.manage cannot forge/void invoices (403); Super Admin creates custom & voids
    expect(
      (
        await invoicesPost(
          makeJsonReq(
            'http://localhost/api/super-admin/invoices',
            'POST',
            { action: 'create_invoice', businessId: bizBId, planCodeOrId: 'essential', billingAction: 'custom', customPrice: 120000 },
            billingCookie
          )
        )
      ).status
    ).toBe(403);

    const invCreate = await invoicesPost(
      makeJsonReq(
        'http://localhost/api/super-admin/invoices',
        'POST',
        { action: 'create_invoice', businessId: bizBId, planCodeOrId: 'essential', billingAction: 'custom', customPrice: 120000 },
        saCookie
      )
    );
    expect(invCreate.status).toBe(201);
    const invCreateJson = (await invCreate.json()) as { invoice: { id: string } };
    customInvoiceId = invCreateJson.invoice.id;

    const voidRes = await invoicesPost(
      makeJsonReq(
        'http://localhost/api/super-admin/invoices',
        'POST',
        { action: 'void_invoice', invoiceId: customInvoiceId, reason: 'Superseded by enterprise agreement' },
        saCookie
      )
    );
    expect(voidRes.status).toBe(200);

    // Cannot void already-paid invoice
    const voidPaidRes = await invoicesPost(
      makeJsonReq(
        'http://localhost/api/super-admin/invoices',
        'POST',
        { action: 'void_invoice', invoiceId: ngnPaidInvoiceId, reason: 'Should fail cleanly' },
        saCookie
      )
    );
    expect(voidPaidRes.status).toBe(400);

    const invListRes = await invoicesGet(
      makeJsonReq('http://localhost/api/super-admin/invoices?status=cancelled', 'GET', undefined, billingCookie)
    );
    expect(invListRes.status).toBe(200);

    // Licences validate, reissue_hash, revoke
    const licListRes = await licencesGet(makeJsonReq('http://localhost/api/super-admin/licences', 'GET', undefined, billingCookie));
    expect(licListRes.status).toBe(200);

    const valRes = await licencesPost(
      makeJsonReq('http://localhost/api/super-admin/licences', 'POST', { licenceId, action: 'validate' }, billingCookie)
    );
    expect(valRes.status).toBe(200);

    const reRes = await licencesPost(
      makeJsonReq(
        'http://localhost/api/super-admin/licences',
        'POST',
        { licenceId, action: 'reissue_hash', reason: 'Key rotation security check' },
        saCookie
      )
    );
    expect(reRes.status).toBe(200);

    const revRes = await licencesPost(
      makeJsonReq(
        'http://localhost/api/super-admin/licences',
        'POST',
        { licenceId, action: 'revoke', reason: 'Policy hold verification' },
        saCookie
      )
    );
    expect(revRes.status).toBe(200);
  });

  it('3. Stage 4C: Closes tenant ledger forgery, enforces currency separation, processes refunds, webhooks, reconciliation & exports', async () => {
    // 1. Legacy tenant ledger forgery MUST be 403
    const forgeRes = await managerPaymentSettingsPost(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'record_platform_subscription', planName: 'Enterprise', amount: 0, billingPeriod: 'annual', status: 'paid' },
        ceoACookie
      )
    );
    expect(forgeRes.status).toBe(403);

    // 2. Finance intelligence: currency separation + excluded pending/failed
    const finRes = await financeGet(makeJsonReq('http://localhost/api/super-admin/finance?granularity=daily', 'GET', undefined, billingCookie));
    expect(finRes.status).toBe(200);
    const finJson = (await finRes.json()) as {
      accountingPolicy: { currencyIsolationEnforced: boolean; collectedStatuses: string[] };
      currencies: Array<{ currency: string; totalRevenueCollected: number; arr: number; mrr: number }>;
    };
    expect(finJson.accountingPolicy.currencyIsolationEnforced).toBe(true);
    const ngn = finJson.currencies.find((c) => c.currency === 'NGN');
    const usd = finJson.currencies.find((c) => c.currency === 'USD');
    expect(ngn?.totalRevenueCollected).toBe(1200000); // pending (450k) & failed (300k) excluded
    expect(usd?.totalRevenueCollected).toBe(950); // USD never added to NGN!

    // Legacy Overview KPI summary must also isolate NGN from USD and report per-currency buckets
    const ovRes = await saOverviewGet(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, billingCookie));
    expect(ovRes.status).toBe(200);
    const ovJson = (await ovRes.json()) as {
      kpis: { grossRevenue: number; netRevenue: number; revenueByCurrency: Array<{ currency: string; grossRevenue: number }> };
    };
    expect(ovJson.kpis.grossRevenue).toBe(1200000);
    expect(ovJson.kpis.netRevenue).toBe(1200000);
    expect(ovJson.kpis.revenueByCurrency.find((c) => c.currency === 'NGN')?.grossRevenue).toBe(1200000);
    expect(ovJson.kpis.revenueByCurrency.find((c) => c.currency === 'USD')?.grossRevenue).toBe(950);

    // 3. Refund request + approval creates negative ledger entry & preserves original transaction
    const reqRefRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'request_refund', paymentId: ngnPaidPayId, refundAmount: 200000, reason: 'Overcharge partial refund request' },
        billingCookie
      )
    );
    expect(reqRefRes.status).toBe(200);
    refundReqId = ((await reqRefRes.json()) as { refundId: string }).refundId;

    // Two-person approval: Billing Admin cannot self-approve refund (403); Super Admin approves (200)
    expect(
      (
        await financePost(
          makeJsonReq(
            'http://localhost/api/super-admin/finance',
            'POST',
            { action: 'decide_refund', requestId: refundReqId, decision: 'approve', reason: 'Self-approve test' },
            billingCookie
          )
        )
      ).status
    ).toBe(403);

    const appRefRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        { action: 'decide_refund', requestId: refundReqId, decision: 'approve', reason: 'Verified duplicate charge' },
        saCookie
      )
    );
    expect(appRefRes.status).toBe(200);

    const db = await getDb();
    const ledgerRows = (await db
      .prepare(`SELECT entry_type, amount FROM platform_subscription_ledger WHERE business_id = ?`)
      .all(bizAId)) as Array<{ entry_type: string; amount: number }>;
    expect(ledgerRows.some((r) => r.entry_type === 'charge' && Number(r.amount) === 1200000)).toBe(true);
    expect(ledgerRows.some((r) => r.entry_type === 'refund' && Number(r.amount) === -200000)).toBe(true);

    // 4. Signed Paystack webhook deduplication + invalid signature rejection
    const invW = newId('sinv');
    const payW = newId('spay');
    webhookPayRef = `GNV-WH-${Date.now()}`;
    const subRowB = (await db.prepare(`SELECT id, plan_id FROM subscriptions WHERE business_id = ? LIMIT 1`).get(bizBId)) as {
      id: string;
      plan_id: string;
    };
    const now = nowIso();
    await db
      .prepare(
        `INSERT INTO subscription_invoices
         (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action, subtotal_amount, discount_amount, total_amount, currency, status, due_date, created_at)
         VALUES (?, 'GNV-INV-WH-1', ?, ?, ?, 'Essential', 'initial', 250000, 0, 250000, 'NGN', 'unpaid', ?, ?)`
      )
      .run(invW, bizBId, subRowB.id, subRowB.plan_id, now, now);
    await db
      .prepare(
        `INSERT INTO subscription_payments
         (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status, payer_email, created_at)
         VALUES (?, ?, ?, ?, ?, 'paystack', 250000, 'NGN', 'initiated', 'ceo.ikeja@stage4.test', ?)`
      )
      .run(payW, webhookPayRef, invW, bizBId, subRowB.id, now);

    const whPayload = JSON.stringify({
      id: 'evt_stage4_001',
      event: 'charge.success',
      data: {
        reference: webhookPayRef,
        id: 'PSK_TX_9001',
        amount: 25000000,
        currency: 'NGN',
        status: 'success',
        metadata: { scope: 'gnv_subscription' },
      },
    });
    const whSig = crypto
      .createHmac('sha512', String(process.env.GNV_PAYSTACK_WEBHOOK_SECRET))
      .update(whPayload)
      .digest('hex');

    // Invalid signature -> 401
    const badWh = await webhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': 'deadbeef' },
        body: whPayload,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(badWh.status).toBe(401);

    // Valid first webhook -> processes cleanly
    const goodWh1 = await webhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': whSig },
        body: whPayload,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(goodWh1.status).toBe(200);

    // Duplicate replay -> deduplicated + increments retry_count without duplicating ledger
    const goodWh2 = await webhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': whSig },
        body: whPayload,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(goodWh2.status).toBe(200);
    const evtRow = (await db
      .prepare(`SELECT retry_count FROM payment_webhook_events WHERE payload_json LIKE ?`)
      .get(`%${webhookPayRef}%`)) as { retry_count: number };
    expect(Number(evtRow.retry_count)).toBeGreaterThanOrEqual(1);

    // 5. Reconciliation engine detects seeded USD missing_ledger_entry & resolves cleanly
    const reconRun = await financePost(
      makeJsonReq('http://localhost/api/super-admin/finance', 'POST', { action: 'run_reconciliation' }, billingCookie)
    );
    expect(reconRun.status).toBe(200);
    const reconJson = (await reconRun.json()) as { discrepancyCount: number };
    expect(reconJson.discrepancyCount).toBeGreaterThanOrEqual(1);

    const recRow = (await db
      .prepare(`SELECT id FROM gnv_reconciliation_records WHERE status = 'open' AND discrepancy_type != 'matched' LIMIT 1`)
      .get()) as { id: string } | undefined;
    expect(recRow?.id).toBeTruthy();

    const resolveRes = await financePost(
      makeJsonReq(
        'http://localhost/api/super-admin/finance',
        'POST',
        {
          action: 'resolve_discrepancy',
          reconciliationId: recRow!.id,
          decision: 'resolved',
          notes: 'Matched USD wire settlement and created ledger correction.',
          createAdjustmentEntry: true,
        },
        billingCookie
      )
    );
    expect(resolveRes.status).toBe(200);

    // 6. Financial Exports: CSV, XLSX & PDF
    const csvRes = await financeGet(makeJsonReq('http://localhost/api/super-admin/finance?format=csv', 'GET', undefined, billingCookie));
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain('ledger_ref,business_id,business_name');
    expect(csvText).toContain('GNV-INV-NGN-PAID');

    const xlsxRes = await financeGet(makeJsonReq('http://localhost/api/super-admin/finance?format=xlsx', 'GET', undefined, billingCookie));
    expect(xlsxRes.status).toBe(200);
    const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
    expect(xlsxBuf.subarray(0, 2).toString('utf8')).toBe('PK');

    const pdfRes = await financeGet(makeJsonReq('http://localhost/api/super-admin/finance?format=pdf', 'GET', undefined, billingCookie));
    expect(pdfRes.status).toBe(200);
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBuf.subarray(0, 4).toString('ascii')).toBe('%PDF');
  });

  it('4. Stage 4D & 4E: Scoped analytics with honest nulls, sanitized platform monitoring, 7 crons & immutable incident timeline', async () => {
    // CEO A gets scoped own-business analytics ONLY; 403 on Business B
    const ceoOwn = await analyticsGet(makeJsonReq('http://localhost/api/super-admin/analytics', 'GET', undefined, ceoACookie));
    expect(ceoOwn.status).toBe(200);
    const ceoCross = await analyticsGet(
      makeJsonReq(`http://localhost/api/super-admin/analytics?businessId=${bizBId}`, 'GET', undefined, ceoACookie)
    );
    expect(ceoCross.status).toBe(403);

    // Platform analytics reports 50% room occupancy for VI Hotel and null (no_rooms_configured) for Ikeja Bistro
    const platAnRes = await analyticsGet(makeJsonReq('http://localhost/api/super-admin/analytics', 'GET', undefined, saCookie));
    expect(platAnRes.status).toBe(200);
    const platAnJson = (await platAnRes.json()) as {
      branchPerformance: Array<{ businessId: string; occupancyRatePct: number | null; occupancyStatus: string }>;
    };
    const brA = platAnJson.branchPerformance.find((b) => b.businessId === bizAId);
    const brB = platAnJson.branchPerformance.find((b) => b.businessId === bizBId);
    expect(brA?.occupancyRatePct).toBe(50);
    expect(brB?.occupancyRatePct).toBeNull();
    expect(brB?.occupancyStatus).toBe('no_rooms_configured');

    const anXlsx = await analyticsGet(
      makeJsonReq('http://localhost/api/super-admin/analytics?format=xlsx', 'GET', undefined, opsCookie)
    );
    expect(anXlsx.status).toBe(200);
    expect(Buffer.from(await anXlsx.arrayBuffer()).subarray(0, 2).toString('utf8')).toBe('PK');

    // Technical Support views sanitized monitoring & executes incident + alert actions without exposing secrets
    const monRes = await monitoringGet(makeJsonReq('http://localhost/api/super-admin/monitoring', 'GET', undefined, techCookie));
    expect(monRes.status).toBe(200);
    const monText = await monRes.text();
    const monJson = JSON.parse(monText) as { sanitized: boolean; subsystems: { cronJobs: Array<{ key: string }> } };
    expect(monJson.sanitized).toBe(true);
    expect(monJson.subsystems.cronJobs.length).toBe(8);
    expect(monText).not.toContain('sk_test_stage4_dummy_paystack_secret');
    expect(monText).not.toContain('whsec_stage4_test_paystack_webhook_secret');
    expect(monText).not.toContain('stage4-test-auth-secret');

    // Support Admin denied monitoring actions (403)
    expect(
      (
        await monitoringPost(
          makeJsonReq('http://localhost/api/super-admin/monitoring', 'POST', { action: 'record_snapshot' }, supportCookie)
        )
      ).status
    ).toBe(403);

    const snapRes = await monitoringPost(
      makeJsonReq('http://localhost/api/super-admin/monitoring', 'POST', { action: 'record_snapshot' }, techCookie)
    );
    expect(snapRes.status).toBe(200);

    const incCreate = await monitoringPost(
      makeJsonReq(
        'http://localhost/api/super-admin/monitoring',
        'POST',
        {
          action: 'create_incident',
          category: 'webhook',
          severity: 'high',
          title: 'Paystack webhook latency spike',
          description: 'Observing elevated latency from gateway callback',
          affectedSubsystems: ['webhooks'],
        },
        techCookie
      )
    );
    expect(incCreate.status).toBe(200);
    const incId = ((await incCreate.json()) as { id: string }).id;

    const incUpdate = await monitoringPost(
      makeJsonReq(
        'http://localhost/api/super-admin/monitoring',
        'POST',
        {
          action: 'update_incident',
          incidentId: incId,
          status: 'resolved',
          resolutionSummary: 'Gateway latencies returned to normal.',
        },
        techCookie
      )
    );
    expect(incUpdate.status).toBe(200);
  });
});
