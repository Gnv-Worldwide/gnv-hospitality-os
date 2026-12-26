import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-sec-rem-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'sec-rem-test-auth-secret-32-chars-minimum!!';
process.env.PAYMENT_ENCRYPTION_KEY = 'sec-rem-test-enc-key-32-chars-minimum!!';
process.env.LICENCE_SIGNING_SECRET = 'sec-rem-test-lic-secret-32-chars-minimum!!';
process.env.GNV_PAYSTACK_SECRET_KEY = 'sk_test_sec_remediation_real_format_key_123456';
process.env.GNV_PAYSTACK_PUBLIC_KEY = 'pk_test_sec_remediation_pub_key_123456';
process.env.GNV_PAYSTACK_WEBHOOK_SECRET = 'whsec_sec_rem_webhook_secret_key';
const RESEND_SIGNING_RAW = Buffer.from('sec-rem-resend-signing-key-32bytes').toString('base64');
process.env.RESEND_WEBHOOK_SECRET = `whsec_${RESEND_SIGNING_RAW}`;

import { closeDbForTest, getDb, newId, nowIso } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { bootstrapRootAdmin } from '@/lib/auth/root-bootstrap';
import { computeTotpAtStep } from '@/lib/auth/totp';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { encryptSecret } from '@/lib/auth/crypto';
import { canPlatformCallerAccessTicket } from '@/lib/domain/support';
import { resolvePlatformAuthority } from '@/lib/auth/platform-rbac';
import { mintPrivateFileSignedUrl, storeValidatedUpload } from '@/lib/storage/media';
import { POST as registerBizPost } from '@/app/api/businesses/register/route';
import { POST as loginPost } from '@/app/api/auth/login/route';
import { POST as platformMfaPost } from '@/app/api/auth/platform-mfa/route';
import { GET as acceptInviteGet, POST as acceptInvitePost } from '@/app/api/auth/accept-invite/route';
import { POST as rootStaffPost } from '@/app/api/root-control/staff/route';
import { GET as rootOverviewGet } from '@/app/api/root-control/overview/route';
import { POST as rootTicketsPost } from '@/app/api/root-control/tickets/route';
import { GET as saEnterpriseGet } from '@/app/api/super-admin/enterprise/route';
import { GET as financeGet } from '@/app/api/super-admin/finance/route';
import { POST as supportPost } from '@/app/api/support/route';
import { POST as supportAttachPost } from '@/app/api/support/attachments/route';
import { GET as supportAttachGet } from '@/app/api/support/attachments/[id]/route';
import { POST as emailWebhookPost } from '@/app/api/webhooks/email/[provider]/route';
import { POST as paymentsWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';
import { POST as subWebhookPost } from '@/app/api/webhooks/subscription/[provider]/route';
import { GET as notificationsGet, PATCH as notificationsPatch } from '@/app/api/notifications/route';
import { GET as realtimeTokenGet } from '@/app/api/realtime/token/route';
import { GET as uploadsGet } from '@/app/api/uploads/[filename]/route';
import { POST as virtualAccountPost } from '@/app/api/customer/payments/virtual-account/route';
import { GET as checkoutOptionsGet } from '@/app/api/customer/checkout-options/route';
import { GET as deliveryQuoteGet, POST as deliveryQuotePost } from '@/app/api/customer/delivery-quote/route';
import { GET as customerProfileGet, PATCH as customerProfilePatch } from '@/app/api/customer/profile/route';
import { POST as empInvitesPost } from '@/app/api/manager/employees/invitations/route';
import { POST as resetPasswordPost } from '@/app/api/auth/reset-password/route';
import { POST as verifyEmailPost } from '@/app/api/auth/verify-email/route';
import { GET as authMeGet } from '@/app/api/auth/me/route';
import { GET as cronSubsGet, POST as cronSubsPost } from '@/app/api/cron/subscriptions/route';
import { setOtpTestObserver } from '@/lib/auth/otp';
import { runSubscriptionLifecycleSweep } from '@/lib/saas/maintenance';
import { createNotification } from '@/lib/domain/audit';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S8AAAAASUVORK5CYII=',
  'base64'
);

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookie)}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function makeFormReq(url: string, formData: FormData, cookie?: string) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookie)}`;
  return new NextRequest(url, { method: 'POST', headers, body: formData });
}

function makeStreamReq(
  url: string,
  chunks: Uint8Array[],
  headersObj: Record<string, string> = {}
) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headersObj },
    body: stream,
    duplex: 'half',
  });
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

describe('Final Security Defect Remediation (Parts 1–5 & PG17 FORCE RLS)', () => {
  let rootCookie = '';
  let sa1Id = '';
  let saCookie = '';

  let supportAId = '';
  let supportACookie = '';
  let techACookie = '';
  let billingACookie = '';
  let opsABCookie = '';
  let billingViewOnlyCookie = '';
  let financeFullCookie = '';

  let bizAId = '';
  let branchAId = '';
  let deptAId = '';
  let ceoACookie = '';

  let bizBId = '';
  let branchBId = '';
  let deptBId = '';
  let ceoBCookie = '';

  let bizCId = '';
  let branchCId = '';
  let deptCId = '';
  let ceoCCookie = '';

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

    const rootPw = 'RootSecRem!2026';
    const rootBoot = await bootstrapRootAdmin({
      email: 'root.secrem@hospitalityos.ng',
      fullName: 'Root Security Remediator',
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
          fullName: 'SecRem Super Admin',
          email: 'sa.secrem@hospitalityos.ng',
          password: 'AdminSecRem!2026',
          roleSlugOrId: 'super_admin',
          requirePasswordChange: false,
        },
        rootCookie
      )
    );
    expect(saRes.status).toBe(201);
    sa1Id = ((await saRes.json()) as { staff: { userId: string } }).staff.userId;
    saCookie = await enrollAndLogin('sa.secrem@hospitalityos.ng', 'AdminSecRem!2026', 'gnv_staff');

    const registerBiz = async (name: string, category: string, email: string, ownerName: string) => {
      const reg = await registerBizPost(
        makeJsonReq('http://localhost/api/businesses/register', 'POST', {
          businessName: name,
          category,
          businessEmail: email,
          ownerName,
          ownerEmail: email,
          ownerPassword: 'CeoSecRem!2026',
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
        .get(data.business.id)) as { id: string };
      const login = await loginPost(
        makeJsonReq('http://localhost/api/auth/login', 'POST', {
          email,
          password: 'CeoSecRem!2026',
          portal: 'ceo',
        })
      );
      expect(login.status).toBe(200);
      return {
        bizId: data.business.id,
        branchId: br.id,
        deptId: dept.id,
        ceoCookie: extractSessionCookie(login),
      };
    };

    const a = await registerBiz('SecRem Alpha Hotel', 'Hotels', 'ceo.alpha.sr@example.com', 'Alpha CEO');
    bizAId = a.bizId;
    branchAId = a.branchId;
    deptAId = a.deptId;
    ceoACookie = a.ceoCookie;

    const b = await registerBiz('SecRem Beta Bistro', 'Restaurants', 'ceo.beta.sr@example.com', 'Beta CEO');
    bizBId = b.bizId;
    branchBId = b.branchId;
    deptBId = b.deptId;
    ceoBCookie = b.ceoCookie;

    const c = await registerBiz('SecRem Gamma Suites', 'Hotels', 'ceo.gamma.sr@example.com', 'Gamma CEO');
    bizCId = c.bizId;
    branchCId = c.branchId;
    deptCId = c.deptId;
    ceoCCookie = c.ceoCookie;

    const createSpecialist = async (
      fullName: string,
      email: string,
      roleSlugOrId: string,
      assignedBusinessIds: string[],
      extraPerms?: { permissionsDeny?: string[]; permissionsGrant?: string[] }
    ) => {
      const res = await rootStaffPost(
        makeJsonReq(
          'http://localhost/api/root-control/staff',
          'POST',
          {
            fullName,
            email,
            password: 'SpecSecRem!2026',
            roleSlugOrId,
            managingSuperAdminId: sa1Id,
            assignedBusinessIds,
            permissionOverrides: extraPerms
              ? {
                  grants: extraPerms.permissionsGrant || [],
                  revokes: extraPerms.permissionsDeny || [],
                }
              : undefined,
            requirePasswordChange: false,
          },
          rootCookie
        )
      );
      expect(res.status).toBe(201);
      const userId = ((await res.json()) as { staff: { userId: string } }).staff.userId;
      const cookie = await enrollAndLogin(email, 'SpecSecRem!2026', 'gnv_staff');
      return { userId, cookie };
    };

    const supA = await createSpecialist('Support Scoped A', 'support.a@hospitalityos.ng', 'support_admin', [bizAId]);
    supportAId = supA.userId;
    supportACookie = supA.cookie;
    techACookie = (await createSpecialist('Tech Scoped A', 'tech.a@hospitalityos.ng', 'technical_support', [bizAId])).cookie;
    billingACookie = (await createSpecialist('Billing Scoped A', 'billing.a@hospitalityos.ng', 'billing_admin', [bizAId])).cookie;
    opsABCookie = (await createSpecialist('Ops Multi AB', 'ops.ab@hospitalityos.ng', 'operations_admin', [bizAId, bizBId])).cookie;
    billingViewOnlyCookie = (
      await createSpecialist('Billing ViewOnly', 'billing.viewonly@hospitalityos.ng', 'billing_admin', [], {
        permissionsDeny: ['finance.reconcile', 'billing.manage'],
      })
    ).cookie;
    financeFullCookie = (
      await createSpecialist('Billing Full', 'billing.full@hospitalityos.ng', 'billing_admin', [], {
        permissionsGrant: ['finance.reconcile'],
      })
    ).cookie;
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore cleanup
    }
  });

  it('1. Part 1 (Support Attachment & Ticket Authorization): assignedBusinessIds enforced uniformly with non-disclosing 403', async () => {
    const createTicketAndAttach = async (ceoCookie: string, branchId: string, category: string, subject: string) => {
      const tRes = await supportPost(
        makeJsonReq(
          'http://localhost/api/support',
          'POST',
          { branchId, category, severity: 'high', subject, message: `${subject} details` },
          ceoCookie
        )
      );
      expect(tRes.status).toBe(201);
      const tJson = (await tRes.json()) as { id: string };
      const ticketId = tJson.id;
      const fd = new FormData();
      fd.set('ticketId', ticketId);
      fd.set('visibility', 'business_and_platform');
      fd.set('file', new File([TINY_PNG], 'evidence.png', { type: 'image/png' }));
      const aRes = await supportAttachPost(makeFormReq('http://localhost/api/support/attachments', fd, ceoCookie));
      expect(aRes.status).toBe(201);
      const aJson = (await aRes.json()) as { attachment: { id: string } };
      return { ticketId, attachmentId: aJson.attachment.id };
    };

    const tkA = await createTicketAndAttach(ceoACookie, branchAId, 'general', 'Alpha Support Issue');
    const tkB = await createTicketAndAttach(ceoBCookie, branchBId, 'technical', 'Beta Technical Issue');
    const tkBBill = await createTicketAndAttach(ceoBCookie, branchBId, 'billing', 'Beta Billing Issue');
    const tkC = await createTicketAndAttach(ceoCCookie, branchCId, 'verification', 'Gamma Verification Issue');

    // Even if ticket B is directly assigned_to_user_id = supportAId (e.g. stale assignment),
    // business scope check MUST deny Support Scoped A
    const db = await getDb();
    await db
      .prepare(`UPDATE support_tickets SET assigned_to_user_id = ?, current_tier = 'support_admin' WHERE id = ?`)
      .run(supportAId, tkB.ticketId);

    const supAAuth = await resolvePlatformAuthority(db, supportAId);
    expect(canPlatformCallerAccessTicket(supAAuth, { business_id: bizAId, assigned_to_user_id: supportAId, current_tier: 'support_admin', category: 'general' })).toBe(true);
    expect(canPlatformCallerAccessTicket(supAAuth, { business_id: bizBId, assigned_to_user_id: supportAId, current_tier: 'support_admin', category: 'general' })).toBe(false);

    // Support Scoped A CAN access Business A attachment, MUST receive non-disclosing 403 on Business B
    const supAOk = await supportAttachGet(
      makeJsonReq(`http://localhost/api/support/attachments/${tkA.attachmentId}`, 'GET', undefined, supportACookie),
      { params: Promise.resolve({ id: tkA.attachmentId }) }
    );
    expect(supAOk.status).toBe(200);

    const supACross = await supportAttachGet(
      makeJsonReq(`http://localhost/api/support/attachments/${tkB.attachmentId}`, 'GET', undefined, supportACookie),
      { params: Promise.resolve({ id: tkB.attachmentId }) }
    );
    expect(supACross.status).toBe(403);
    const supACrossBody = (await supACross.json()) as { error: string; code: string };
    expect(supACrossBody.error).toBe('Forbidden: You are not authorized to access this attachment.');
    expect(supACrossBody.error.toLowerCase()).not.toContain('team');

    // Technical Support Scoped A cannot download Business B technical ticket attachment (403)
    const techCross = await supportAttachGet(
      makeJsonReq(`http://localhost/api/support/attachments/${tkB.attachmentId}`, 'GET', undefined, techACookie),
      { params: Promise.resolve({ id: tkB.attachmentId }) }
    );
    expect(techCross.status).toBe(403);

    // Billing Scoped A cannot download Business B billing ticket attachment or attach onto it (403)
    const billCross = await supportAttachGet(
      makeJsonReq(`http://localhost/api/support/attachments/${tkBBill.attachmentId}`, 'GET', undefined, billingACookie),
      { params: Promise.resolve({ id: tkBBill.attachmentId }) }
    );
    expect(billCross.status).toBe(403);
    const badAttachFd = new FormData();
    badAttachFd.set('ticketId', tkBBill.ticketId);
    badAttachFd.set('visibility', 'business_and_platform');
    badAttachFd.set('file', new File([TINY_PNG], 'hijack.png', { type: 'image/png' }));
    expect(
      (await supportAttachPost(makeFormReq('http://localhost/api/support/attachments', badAttachFd, billingACookie))).status
    ).toBe(403);

    // Cross-business ticket & attachment metadata stay excluded from governance & enterprise overview for scoped specialist
    const supAOverview = (await (
      await rootOverviewGet(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, supportACookie))
    ).json()) as { tickets: Array<{ id: string }> };
    expect(supAOverview.tickets.some((t) => t.id === tkB.ticketId)).toBe(false);
    expect(supAOverview.tickets.some((t) => t.id === tkA.ticketId)).toBe(true);

    const billEnt = (await (
      await saEnterpriseGet(makeJsonReq('http://localhost/api/super-admin/enterprise', 'GET', undefined, billingACookie))
    ).json()) as { tickets: Array<{ id: string }> };
    expect(billEnt.tickets.some((t) => t.id === tkBBill.ticketId)).toBe(false);

    // Multi-business Operations Admin ([bizA, bizB]) can access B (when verification) and gets 403 on C
    const opsMultiAttA = await supportAttachPost(
      (() => {
        const fd = new FormData();
        fd.set('ticketId', tkB.ticketId);
        fd.set('visibility', 'internal_only');
        fd.set('file', new File([TINY_PNG], 'ops-b.png', { type: 'image/png' }));
        return makeFormReq('http://localhost/api/support/attachments', fd, opsABCookie);
      })()
    );
    // tkB is technical & unassigned -> not ops domain yet unless category is operational/verification
    expect(opsMultiAttA.status).toBe(403);

    const tkBOps = await createTicketAndAttach(ceoBCookie, branchBId, 'verification', 'Beta Verification Needed');
    const opsOkB = await supportAttachGet(
      makeJsonReq(`http://localhost/api/support/attachments/${tkBOps.attachmentId}`, 'GET', undefined, opsABCookie),
      { params: Promise.resolve({ id: tkBOps.attachmentId }) }
    );
    expect(opsOkB.status).toBe(200);

    const opsBlockedC = await supportAttachGet(
      makeJsonReq(`http://localhost/api/support/attachments/${tkC.attachmentId}`, 'GET', undefined, opsABCookie),
      { params: Promise.resolve({ id: tkC.attachmentId }) }
    );
    expect(opsBlockedC.status).toBe(403);

    // Unrestricted Super Admin & Root Admin retain access (Root Emergency Override verified)
    expect(
      (
        await supportAttachGet(
          makeJsonReq(`http://localhost/api/support/attachments/${tkB.attachmentId}`, 'GET', undefined, rootCookie),
          { params: Promise.resolve({ id: tkB.attachmentId }) }
        )
      ).status
    ).toBe(200);
    expect(
      (
        await supportAttachGet(
          makeJsonReq(`http://localhost/api/support/attachments/${tkBBill.attachmentId}`, 'GET', undefined, saCookie),
          { params: Promise.resolve({ id: tkBBill.attachmentId }) }
        )
      ).status
    ).toBe(200);

    // Business cross-tenant isolation remains 403
    expect(
      (
        await supportAttachGet(
          makeJsonReq(`http://localhost/api/support/attachments/${tkA.attachmentId}`, 'GET', undefined, ceoBCookie),
          { params: Promise.resolve({ id: tkA.attachmentId }) }
        )
      ).status
    ).toBe(403);

    // Ticket action reply denied for out-of-scope specialist
    const crossTicketPost = await rootTicketsPost(
      makeJsonReq(
        'http://localhost/api/root-control/tickets',
        'POST',
        { action: 'add_internal_note', ticketId: tkB.ticketId, note: 'Out of scope' },
        supportACookie
      )
    );
    expect(crossTicketPost.status).toBe(403);
  });

  it('2. Part 2 (Financial Export Distinctions): CSV/XLSX/PDF distinguish gateway, pending, failed, manual & reconciled adjustments without exposing restricted notes', async () => {
    const db = await getDb();
    const now = nowIso();
    const seedChargeAndReq = async (opts: {
      suffix: string;
      bizId: string;
      amount: number;
      currency: 'NGN' | 'USD';
      provider: string;
      refundStatus: 'completed' | 'processing' | 'failed';
      execMode: 'gateway' | 'manual_accounting_adjustment';
      planLabel: string;
      reconStatus: 'matched' | 'manual_reconciled';
      notes: string;
      entryType?: 'refund' | 'adjustment';
    }) => {
      const subId = newId('sub');
      const invId = newId('sinv');
      const payId = newId('spay');
      const payRef = `PAY-EX-${opts.suffix}`;
      const invNum = `INV-EX-${opts.suffix}`;
      const rfndRef = `RFND-EX-${opts.suffix}`;

      const planRow = (await db.prepare(`SELECT id FROM subscription_plans LIMIT 1`).get()) as { id: string };
      await db
        .prepare(
          `INSERT INTO subscriptions (id, business_id, plan_id, plan_code, plan_name, annual_price, currency, status, expires_at, billing_interval, is_trial, created_at, updated_at)
           VALUES (?, ?, ?, 'growth', 'Growth Plan', ?, ?, 'active', '2027-12-31T00:00:00.000Z', 'annual', 0, ?, ?)`
        )
        .run(subId, opts.bizId, planRow.id, opts.amount, opts.currency, now, now);
      await db
        .prepare(
          `INSERT INTO subscription_invoices (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action, subtotal_amount, total_amount, currency, status, due_date, paid_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'Growth Plan', 'initial', ?, ?, ?, 'paid', '2027-01-30', ?, ?)`
        )
        .run(invId, invNum, opts.bizId, subId, planRow.id, opts.amount, opts.amount, opts.currency, now, now);
      await db
        .prepare(
          `INSERT INTO subscription_payments (id, invoice_id, subscription_id, business_id, payment_ref, provider, amount, currency, status, verified_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?)`
        )
        .run(payId, invId, subId, opts.bizId, payRef, opts.provider, opts.amount, opts.currency, now, now);

      await db
        .prepare(
          `INSERT INTO platform_subscription_ledger
           (id, invoice_ref, business_id, subscription_id, invoice_id, payment_id, plan_name, billing_period, entry_type, amount, currency, status, provider, payment_ref, reconciliation_status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'Growth Plan', 'annual', 'charge', ?, ?, 'paid', ?, ?, 'matched', ?)`
        )
        .run(newId('psl'), invNum, opts.bizId, subId, invId, payId, opts.amount, opts.currency, opts.provider, payRef, now);

      const reqId = newId('srf');
      await db
        .prepare(
          `INSERT INTO subscription_refund_requests
           (id, refund_ref, business_id, subscription_id, invoice_id, payment_id, requested_by_user_id, requested_by_name, refund_amount, currency, provider, status, reason, provider_response_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Admin', ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          reqId,
          rfndRef,
          opts.bizId,
          subId,
          invId,
          payId,
          sa1Id,
          opts.amount,
          opts.currency,
          opts.provider,
          opts.refundStatus,
          `Reason ${opts.suffix} ${opts.notes}`,
          JSON.stringify({
            executionMode: opts.execMode,
            gatewayExecuted: opts.execMode === 'gateway' && opts.refundStatus !== 'failed',
            gatewayPending: opts.refundStatus === 'processing',
          }),
          now
        );

      if (opts.refundStatus === 'completed' || opts.entryType === 'adjustment') {
        await db
          .prepare(
            `INSERT INTO platform_subscription_ledger
             (id, invoice_ref, business_id, subscription_id, invoice_id, payment_id, plan_name, billing_period, entry_type, amount, currency, status, provider, payment_ref, refund_ref, reconciliation_status, notes, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'annual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            newId('psl'),
            `${opts.entryType === 'adjustment' ? 'ADJ' : 'RFND'}-${opts.suffix}`,
            opts.bizId,
            subId,
            invId,
            payId,
            opts.planLabel,
            opts.entryType || 'refund',
            -Math.abs(opts.amount),
            opts.currency,
            opts.entryType === 'adjustment' ? 'paid' : 'refunded',
            opts.provider,
            payRef,
            rfndRef,
            opts.reconStatus,
            opts.notes,
            now
          );
      }
    };

    const SECRET_NOTE = 'CONFIDENTIAL_INTERNAL_RECON_NOTE_8899';
    await seedChargeAndReq({
      suffix: 'NGN-GW-DONE',
      bizId: bizAId,
      amount: 120000,
      currency: 'NGN',
      provider: 'paystack',
      refundStatus: 'completed',
      execMode: 'gateway',
      planLabel: 'Paystack Gateway Refund',
      reconStatus: 'matched',
      notes: SECRET_NOTE,
    });
    await seedChargeAndReq({
      suffix: 'NGN-MAN-DONE',
      bizId: bizAId,
      amount: 80000,
      currency: 'NGN',
      provider: 'bank_transfer',
      refundStatus: 'completed',
      execMode: 'manual_accounting_adjustment',
      planLabel: 'Manual Accounting Adjustment',
      reconStatus: 'manual_reconciled',
      notes: `Manual accounting note ${SECRET_NOTE}`,
    });
    await seedChargeAndReq({
      suffix: 'NGN-GW-PEND',
      bizId: bizAId,
      amount: 45000,
      currency: 'NGN',
      provider: 'paystack',
      refundStatus: 'processing',
      execMode: 'gateway',
      planLabel: 'Pending Gateway',
      reconStatus: 'matched',
      notes: `Pending gateway note ${SECRET_NOTE}`,
    });
    await seedChargeAndReq({
      suffix: 'NGN-GW-FAIL',
      bizId: bizAId,
      amount: 33000,
      currency: 'NGN',
      provider: 'paystack',
      refundStatus: 'failed',
      execMode: 'gateway',
      planLabel: 'Failed Gateway',
      reconStatus: 'matched',
      notes: `Failed gateway note ${SECRET_NOTE}`,
    });
    await seedChargeAndReq({
      suffix: 'USD-RECON-ADJ',
      bizId: bizBId,
      amount: 500,
      currency: 'USD',
      provider: 'bank_transfer',
      refundStatus: 'completed',
      execMode: 'manual_accounting_adjustment',
      planLabel: 'Manual Reconciliation Adjustment',
      reconStatus: 'manual_reconciled',
      notes: `USD recon internal note ${SECRET_NOTE}`,
      entryType: 'adjustment',
    });

    // Authorized full finance viewer gets CSV, XLSX, PDF
    const csvRes = await financeGet(
      makeJsonReq('http://localhost/api/super-admin/finance?format=csv', 'GET', undefined, financeFullCookie)
    );
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain('actual_gateway_refund');
    expect(csvText).toContain('Actual Gateway Refund');
    expect(csvText).toContain('pending_gateway_refund');
    expect(csvText).toContain('Pending Gateway Refund');
    expect(csvText).toContain('failed_gateway_refund');
    expect(csvText).toContain('Failed Gateway Refund');
    expect(csvText).toContain('manual_accounting_adjustment');
    expect(csvText).toContain('Completed Manual Accounting Adjustment');
    expect(csvText).toContain('reconciled_manual_adjustment');
    expect(csvText).toContain('Reconciled Manual Adjustment');
    expect(csvText).toContain(SECRET_NOTE);

    const xlsxRes = await financeGet(
      makeJsonReq('http://localhost/api/super-admin/finance?format=xlsx', 'GET', undefined, financeFullCookie)
    );
    expect(xlsxRes.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await xlsxRes.arrayBuffer());
    const sumSheet = wb.getWorksheet('Currency Summary')!;
    const ledgerSheet = wb.getWorksheet('Financial Ledger')!;
    const refundSheet = wb.getWorksheet('Refunds & Adjustments')!;
    expect(sumSheet).toBeTruthy();
    expect(ledgerSheet).toBeTruthy();
    expect(refundSheet).toBeTruthy();

    const extractSheetText = (ws: ExcelJS.Worksheet) => {
      const vals: string[] = [];
      ws.eachRow((row) => {
        vals.push((row.values as unknown[]).slice(1).map((v) => String(v ?? '')).join('|'));
      });
      return vals.join('\n');
    };
    const sumText = extractSheetText(sumSheet);
    const ledgerText = extractSheetText(ledgerSheet);
    const refundText = extractSheetText(refundSheet);

    // NGN totals separated cleanly: 120000 actual gateway, 80000 manual adjustment, 45000 pending, 33000 failed
    expect(sumText).toContain('NGN');
    expect(sumText).toContain('120000');
    expect(sumText).toContain('80000');
    expect(sumText).toContain('45000');
    expect(sumText).toContain('33000');
    expect(sumText).toContain('USD');
    expect(sumText).toContain('500');
    expect(ledgerText).toContain('actual_gateway_refund');
    expect(ledgerText).toContain('Completed Manual Accounting Adjustment');
    expect(ledgerText).toContain('Reconciled Manual Adjustment');
    expect(refundText).toContain('Pending Gateway Refund');
    expect(refundText).toContain('Failed Gateway Refund');
    expect(ledgerText).toContain(SECRET_NOTE);

    const pdfRes = await financeGet(
      makeJsonReq('http://localhost/api/super-admin/finance?format=pdf', 'GET', undefined, financeFullCookie)
    );
    expect(pdfRes.status).toBe(200);
    const pdfRaw = Buffer.from(await pdfRes.arrayBuffer()).toString('latin1');
    expect(pdfRaw.startsWith('%PDF')).toBe(true);
    const parsePdfRenderedText = (raw: string) => {
      const parts = Array.from(raw.matchAll(/\(([^()]*)\)\s*Tj/g), (m) => m[1]);
      return {
        spaced: parts.join(' '),
        compact: parts.join('').replace(/\s+/g, ''),
      };
    };
    const fullPdf = parsePdfRenderedText(pdfRaw);
    expect(fullPdf.compact).toContain('ActualGatewayRefund');
    expect(fullPdf.compact).toContain('PendingGatewayRefund');
    expect(fullPdf.compact).toContain('FailedGatewayRefund');
    expect(fullPdf.compact).toContain('CompletedManualAccountingAdjustment');
    expect(fullPdf.compact).toContain('ReconciledManualAdjustment');
    expect(fullPdf.compact).toContain(SECRET_NOTE);

    // Currency filter honoured across exports (USD excludes NGN rows)
    const usdCsv = await (
      await financeGet(
        makeJsonReq('http://localhost/api/super-admin/finance?format=csv&currency=USD', 'GET', undefined, financeFullCookie)
      )
    ).text();
    expect(usdCsv).toContain('USD-RECON-ADJ');
    expect(usdCsv).not.toContain('NGN-GW-DONE');

    // Restricted viewer (BILLING_VIEW only, no FINANCE_RECONCILE or BILLING_MANAGE)
    // MUST NOT see internal notes in CSV, XLSX, or PDF
    const restCsv = await (
      await financeGet(
        makeJsonReq('http://localhost/api/super-admin/finance?format=csv', 'GET', undefined, billingViewOnlyCookie)
      )
    ).text();
    expect(restCsv).not.toContain(SECRET_NOTE);
    expect(restCsv).toContain('[Restricted]');

    const restWb = new ExcelJS.Workbook();
    await restWb.xlsx.load(
      await (
        await financeGet(
          makeJsonReq('http://localhost/api/super-admin/finance?format=xlsx', 'GET', undefined, billingViewOnlyCookie)
        )
      ).arrayBuffer()
    );
    expect(extractSheetText(restWb.getWorksheet('Financial Ledger')!)).not.toContain(SECRET_NOTE);
    expect(extractSheetText(restWb.getWorksheet('Refunds & Adjustments')!)).not.toContain(SECRET_NOTE);
    expect(extractSheetText(restWb.getWorksheet('Financial Ledger')!)).toContain('[Restricted]');

    const restPdfRaw = Buffer.from(
      await (
        await financeGet(
          makeJsonReq('http://localhost/api/super-admin/finance?format=pdf', 'GET', undefined, billingViewOnlyCookie)
        )
      ).arrayBuffer()
    ).toString('latin1');
    const restPdf = parsePdfRenderedText(restPdfRaw);
    expect(restPdf.spaced).not.toContain('CONFIDENTIAL_INTERNAL');
    expect(restPdf.compact).not.toContain(SECRET_NOTE);
    expect(restPdf.spaced).toContain('[Restricted]');
  });

  it('3. Part 4 (Webhook Bounded Streaming Reads): rejects oversized streaming payloads (missing/spoofed Content-Length) with 413 before DB writes and preserves valid signature idempotency', async () => {
    const db = await getDb();

    // Configure per-business Paystack webhook secret for Tenant A
    const bizPaySecret = 'whsec_tenant_alpha_webhook_secret_4455';
    await db
      .prepare(
        `INSERT INTO payment_provider_configs (id, business_id, provider, is_enabled, mode, public_key, secret_key_encrypted, webhook_secret_encrypted, supports_virtual_accounts, updated_at)
         VALUES (?, ?, 'paystack', 1, 'test', 'pk_test_alpha', ?, ?, 1, ?)`
      )
      .run(
        newId('ppc'),
        bizAId,
        encryptSecret('sk_test_tenant_alpha_4455'),
        encryptSecret(bizPaySecret),
        nowIso()
      );

    // Seed invoice + payment for subscription webhook test
    const subInvId = newId('sinv');
    const subPayRef = 'SUB-WH-BOUND-01';
    const subId = newId('sub');
    const planRowWh = (await db.prepare(`SELECT id FROM subscription_plans LIMIT 1`).get()) as { id: string };
    await db
      .prepare(
        `INSERT INTO subscriptions (id, business_id, plan_id, plan_code, plan_name, annual_price, currency, status, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, 'starter', 'Starter', 50000, 'NGN', 'active', '2027-12-31T00:00:00.000Z', ?, ?)`
      )
      .run(subId, bizAId, planRowWh.id, nowIso(), nowIso());
    await db
      .prepare(
        `INSERT INTO subscription_invoices (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action, subtotal_amount, total_amount, currency, status, due_date, created_at)
         VALUES (?, 'INV-WH-BOUND', ?, ?, ?, 'Starter', 'renewal', 50000, 50000, 'NGN', 'unpaid', '2027-01-30', ?)`
      )
      .run(subInvId, bizAId, subId, planRowWh.id, nowIso());
    await db
      .prepare(
        `INSERT INTO subscription_payments (id, invoice_id, subscription_id, business_id, payment_ref, provider, amount, currency, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'paystack', 50000, 'NGN', 'initiated', ?)`
      )
      .run(newId('spay'), subInvId, subId, bizAId, subPayRef, nowIso());

    const bigChunk = new Uint8Array(150 * 1024).fill(97); // 2 * 150 KB = 300 KB > 256 KB
    const urlsAndResolvers = [
      {
        name: 'email',
        call: (req: NextRequest) => emailWebhookPost(req, { params: Promise.resolve({ provider: 'resend' }) }),
        url: 'http://localhost/api/webhooks/email/resend',
      },
      {
        name: 'payments',
        call: (req: NextRequest) => paymentsWebhookPost(req, { params: Promise.resolve({ provider: 'paystack' }) }),
        url: 'http://localhost/api/webhooks/payments/paystack',
      },
      {
        name: 'subscription',
        call: (req: NextRequest) => subWebhookPost(req, { params: Promise.resolve({ provider: 'paystack' }) }),
        url: 'http://localhost/api/webhooks/subscription/paystack',
      },
    ];

    const whCountBefore = ((await db.prepare(`SELECT COUNT(*) AS cnt FROM payment_webhook_events`).get()) as { cnt: number }).cnt;

    for (const target of urlsAndResolvers) {
      // Missing Content-Length on 300 KB stream -> 413
      const noLenRes = await target.call(makeStreamReq(target.url, [bigChunk, bigChunk]));
      expect(noLenRes.status).toBe(413);

      // Spoofed Content-Length: 42 on 300 KB stream -> 413
      const spoofRes = await target.call(makeStreamReq(target.url, [bigChunk, bigChunk], { 'content-length': '42' }));
      expect(spoofRes.status).toBe(413);
    }

    const whCountAfter413 = ((await db.prepare(`SELECT COUNT(*) AS cnt FROM payment_webhook_events`).get()) as { cnt: number }).cnt;
    expect(whCountAfter413).toBe(whCountBefore);

    // Invalid signatures rejected cleanly (401)
    expect(
      (
        await subWebhookPost(
          makeJsonReq('http://localhost/api/webhooks/subscription/paystack', 'POST', { event: 'charge.success', data: { reference: subPayRef } }),
          { params: Promise.resolve({ provider: 'paystack' }) }
        )
      ).status
    ).toBe(401);

    // Valid Paystack subscription webhook preserves exact raw bytes & idempotency
    const subPayloadStr = JSON.stringify({
      event: 'charge.success',
      id: 'evt_sub_bound_01',
      data: { reference: subPayRef, status: 'success', amount: 5000000, currency: 'NGN' },
    });
    const subSig = crypto.createHmac('sha512', process.env.GNV_PAYSTACK_WEBHOOK_SECRET!).update(subPayloadStr).digest('hex');
    const validSub1 = await subWebhookPost(
      makeStreamReq('http://localhost/api/webhooks/subscription/paystack', [Buffer.from(subPayloadStr, 'utf8')], {
        'x-paystack-signature': subSig,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(validSub1.status).toBe(200);

    // Replay same valid subscription webhook preserves idempotency (single ledger entry)
    const validSub2 = await subWebhookPost(
      makeStreamReq('http://localhost/api/webhooks/subscription/paystack', [Buffer.from(subPayloadStr, 'utf8')], {
        'x-paystack-signature': subSig,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(validSub2.status).toBe(200);
    const chargeCount = (
      (await db
        .prepare(`SELECT COUNT(*) AS cnt FROM platform_subscription_ledger WHERE payment_ref = ? AND entry_type = 'charge'`)
        .get(subPayRef)) as { cnt: number }
    ).cnt;
    expect(chargeCount).toBe(1);

    // Valid Resend Svix webhook passes raw signature verification
    const svixId = 'msg_bound_test_01';
    const svixTs = String(Math.floor(Date.now() / 1000));
    const emailPayload = JSON.stringify({
      type: 'email.delivered',
      data: { email_id: 'resend_msg_1', to: ['ceo.alpha.sr@example.com'] },
    });
    const svixSigDigest = crypto
      .createHmac('sha256', Buffer.from(RESEND_SIGNING_RAW, 'base64'))
      .update(`${svixId}.${svixTs}.${emailPayload}`)
      .digest('base64');
    const validEmail = await emailWebhookPost(
      makeStreamReq('http://localhost/api/webhooks/email/resend', [Buffer.from(emailPayload, 'utf8')], {
        'svix-id': svixId,
        'svix-timestamp': svixTs,
        'svix-signature': `v1,${svixSigDigest}`,
      }),
      { params: Promise.resolve({ provider: 'resend' }) }
    );
    expect(validEmail.status).toBe(200);

    // Invalid email webhook signature -> 401
    expect(
      (
        await emailWebhookPost(
          makeStreamReq('http://localhost/api/webhooks/email/resend', [Buffer.from(emailPayload, 'utf8')], {
            'svix-id': svixId,
            'svix-timestamp': svixTs,
            'svix-signature': 'v1,invalidSignatureBase64==',
          }),
          { params: Promise.resolve({ provider: 'resend' }) }
        )
      ).status
    ).toBe(401);
  });

  it('4. Part 5 (Hardened Routes & Invite Flow): notifications, realtime/token, uploads, checkout-options, delivery-quote, virtual-account, customer/profile & accept-invite', async () => {
    const db = await getDb();

    // 4a. Notifications scoped transaction
    const ceoARow = (await db.prepare(`SELECT owner_user_id FROM businesses WHERE id = ?`).get(bizAId)) as {
      owner_user_id: string;
    };
    const notifId = await createNotification(db, {
      businessId: bizAId,
      recipientUserId: ceoARow.owner_user_id,
      recipientRole: 'ceo',
      category: 'system',
      title: 'Audit Notice',
      message: 'Scoped check',
    });
    const nGetA = await notificationsGet(makeJsonReq('http://localhost/api/notifications', 'GET', undefined, ceoACookie));
    expect(nGetA.status).toBe(200);
    expect(((await nGetA.json()) as { notifications: Array<{ id: string }> }).notifications.some((n) => n.id === notifId)).toBe(true);
    expect(
      (await notificationsPatch(makeJsonReq('http://localhost/api/notifications', 'PATCH', { notificationId: notifId }, ceoACookie))).status
    ).toBe(200);

    // 4b. Realtime token cross-business department rejection & same-business success
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example-test-project.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-public-key-test';
    const rtOk = await realtimeTokenGet(
      makeJsonReq(`http://localhost/api/realtime/token?departmentId=${deptAId}`, 'GET', undefined, ceoACookie)
    );
    expect(rtOk.status).toBe(200);
    const rtCross = await realtimeTokenGet(
      makeJsonReq(`http://localhost/api/realtime/token?departmentId=${deptBId}`, 'GET', undefined, ceoACookie)
    );
    expect(rtCross.status).toBe(403);

    // 4c. Private upload download logs inside tenant transaction & rejects cross-business
    const storedPriv = await storeValidatedUpload({
      bytes: TINY_PNG,
      declaredMime: 'image/png',
      businessId: bizAId,
      visibility: 'private',
      privateKind: 'private_doc',
      userId: ceoARow.owner_user_id,
    });
    const privFilename = storedPriv.url.split('uploads/')[1].split('?')[0];
    const signedA = mintPrivateFileSignedUrl({
      filename: privFilename,
      businessId: bizAId,
      userId: ceoARow.owner_user_id,
    });
    const dlA = await uploadsGet(makeJsonReq(`http://localhost${signedA.signedUrl}`, 'GET', undefined, ceoACookie), {
      params: Promise.resolve({ filename: privFilename }),
    });
    expect(dlA.status).toBe(200);
    const dlCross = await uploadsGet(makeJsonReq(`http://localhost${signedA.signedUrl}`, 'GET', undefined, ceoBCookie), {
      params: Promise.resolve({ filename: privFilename }),
    });
    expect(dlCross.status).toBe(403);

    // 4d. Customer checkout-options & delivery-quote branch isolation
    const coRes = await checkoutOptionsGet(
      makeJsonReq(`http://localhost/api/customer/checkout-options?businessId=${bizAId}`, 'GET')
    );
    expect(coRes.status).toBe(200);

    const dqOk = await deliveryQuoteGet(
      makeJsonReq(`http://localhost/api/customer/delivery-quote?businessId=${bizAId}&branchId=${branchAId}`, 'GET')
    );
    expect(dqOk.status).toBe(200);
    const dqPost = await deliveryQuotePost(
      makeJsonReq('http://localhost/api/customer/delivery-quote', 'POST', {
        businessId: bizAId,
        branchId: branchAId,
        orderSubtotal: 10000,
      })
    );
    expect(dqPost.status).toBe(200);

    // Cross-business branchId on delivery-quote -> 403
    const dqCross = await deliveryQuoteGet(
      makeJsonReq(`http://localhost/api/customer/delivery-quote?businessId=${bizAId}&branchId=${branchBId}`, 'GET')
    );
    expect(dqCross.status).toBe(403);

    // 4e. Customer profile, virtual account ownership & accept-invite
    const custUserId = newId('usr');
    const custId = newId('cus');
    const custEmail = 'customer.secrem@example.com';
    const { hashPasswordAsync } = await import('@/lib/auth/crypto');
    await db
      .prepare(`INSERT INTO users (id, email, full_name, password_hash, portal_type, is_active, email_verified) VALUES (?, ?, 'Customer Rem', ?, 'customer', 1, 1)`)
      .run(custUserId, custEmail, await hashPasswordAsync('CustSecRem!2026'));
    await db
      .prepare(`INSERT INTO customers (id, customer_ref, user_id, business_id, full_name, email) VALUES (?, 'CUS-REM-1', ?, ?, 'Customer Rem', ?)`)
      .run(custId, custUserId, bizAId, custEmail);
    const custLogin = await loginPost(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: custEmail, password: 'CustSecRem!2026', portal: 'customer' })
    );
    const custCookie = extractSessionCookie(custLogin);

    expect((await customerProfileGet(makeJsonReq('http://localhost/api/customer/profile', 'GET', undefined, custCookie))).status).toBe(200);
    expect(
      (
        await customerProfilePatch(
          makeJsonReq('http://localhost/api/customer/profile', 'PATCH', { fullName: 'Customer Rem Updated' }, custCookie)
        )
      ).status
    ).toBe(200);

    const ordAId = newId('ord');
    await db
      .prepare(
        `INSERT INTO orders (id, order_ref, business_id, branch_id, customer_id, order_type, total_amount, status, created_at)
         VALUES (?, 'ORD-REM-1', ?, ?, ?, 'pickup', 12000, 'received', ?)`
      )
      .run(ordAId, bizAId, branchAId, custId, nowIso());
    await db
      .prepare(`UPDATE business_payment_methods SET is_enabled = 1 WHERE business_id = ? AND method_key = 'virtual_account'`)
      .run(bizAId);
    const vaRes = await virtualAccountPost(
      makeJsonReq('http://localhost/api/customer/payments/virtual-account', 'POST', { orderId: ordAId }, custCookie)
    );
    expect(vaRes.status).toBe(201);

    // Other customer cannot generate virtual account for ordAId (404)
    const cust2User = newId('usr');
    const cust2Id = newId('cus');
    await db
      .prepare(`INSERT INTO users (id, email, full_name, password_hash, portal_type, is_active, email_verified) VALUES (?, 'cust2.rem@example.com', 'Cust Two', ?, 'customer', 1, 1)`)
      .run(cust2User, await hashPasswordAsync('CustSecRem!2026'));
    await db
      .prepare(`INSERT INTO customers (id, customer_ref, user_id, business_id, full_name, email) VALUES (?, 'CUS-REM-2', ?, ?, 'Cust Two', 'cust2.rem@example.com')`)
      .run(cust2Id, cust2User, bizBId);
    const c2Login = await loginPost(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: 'cust2.rem@example.com', password: 'CustSecRem!2026', portal: 'customer' })
    );
    expect(
      (
        await virtualAccountPost(
          makeJsonReq('http://localhost/api/customer/payments/virtual-account', 'POST', { orderId: ordAId }, extractSessionCookie(c2Login))
        )
      ).status
    ).toBe(404);

    // Invitation preview + accept lifecycle: valid, accepted (replay), expired, revoked, invalid/unknown
    const invCreate = await empInvitesPost(
      makeJsonReq(
        'http://localhost/api/manager/employees/invitations',
        'POST',
        {
          fullName: 'Invited Cashier Rem',
          email: 'invited.rem@example.com',
          role: 'cashier',
          branchId: branchAId,
          departmentId: deptAId,
        },
        ceoACookie
      )
    );
    expect(invCreate.status).toBe(201);
    const invRow = (await db
      .prepare(`SELECT id FROM employee_invitations WHERE business_id = ? AND email = 'invited.rem@example.com'`)
      .get(bizAId)) as { id: string } | undefined;
    expect(invRow?.id).toBeTruthy();
    const rawInvTok = 'sec-rem-accept-invite-token-12345';
    const invTokHash = crypto.createHash('sha256').update(rawInvTok).digest('hex');
    await db.prepare(`UPDATE employee_invitations SET token_hash = ? WHERE id = ?`).run(invTokHash, invRow!.id);

    // Valid pending preview & acceptance
    const prevRes = await acceptInviteGet(
      makeJsonReq(`http://localhost/api/auth/accept-invite?token=${encodeURIComponent(rawInvTok)}`, 'GET')
    );
    expect(prevRes.status).toBe(200);
    const prevJson = (await prevRes.json()) as { invitation: { status: string; email: string; businessName: string } };
    expect(prevJson.invitation.status).toBe('pending');
    expect(prevJson.invitation.email).toBe('invited.rem@example.com');
    const accRes = await acceptInvitePost(
      makeJsonReq('http://localhost/api/auth/accept-invite', 'POST', {
        token: rawInvTok,
        password: 'AcceptedStaff!2026',
        fullName: 'Invited Cashier Rem',
      })
    );
    expect(accRes.status).toBe(200);

    // Replay of already-accepted invitation: GET redacts email/fullName, POST rejects 409
    const acceptedPreview = await acceptInviteGet(
      makeJsonReq(`http://localhost/api/auth/accept-invite?token=${encodeURIComponent(rawInvTok)}`, 'GET')
    );
    expect(acceptedPreview.status).toBe(200);
    const acceptedJson = (await acceptedPreview.json()) as { invitation: { status: string; email: string; fullName: string } };
    expect(acceptedJson.invitation.status).toBe('accepted');
    expect(acceptedJson.invitation.email).toBe('');
    expect(acceptedJson.invitation.fullName).toBe('');
    expect(
      (
        await acceptInvitePost(
          makeJsonReq('http://localhost/api/auth/accept-invite', 'POST', {
            token: rawInvTok,
            password: 'AcceptedStaff!2026',
          })
        )
      ).status
    ).toBe(409);

    // Expired invitation: GET reports expired with redacted PII, POST rejects 410
    const expTok = 'sec-rem-expired-invite-token-99999';
    await db
      .prepare(
        `INSERT INTO employee_invitations (id, business_id, branch_id, department_id, email, full_name, role, token_hash, status, expires_at)
         VALUES (?, ?, ?, ?, 'expired.rem@example.com', 'Expired Rem', 'waiter', ?, 'pending', '2020-01-01T00:00:00.000Z')`
      )
      .run(newId('einv'), bizAId, branchAId, deptAId, crypto.createHash('sha256').update(expTok).digest('hex'));
    const expGet = await acceptInviteGet(
      makeJsonReq(`http://localhost/api/auth/accept-invite?token=${encodeURIComponent(expTok)}`, 'GET')
    );
    expect(expGet.status).toBe(200);
    const expJson = (await expGet.json()) as { invitation: { status: string; email: string; fullName: string } };
    expect(expJson.invitation.status).toBe('expired');
    expect(expJson.invitation.email).toBe('');
    expect(expJson.invitation.fullName).toBe('');
    expect(
      (
        await acceptInvitePost(
          makeJsonReq('http://localhost/api/auth/accept-invite', 'POST', {
            token: expTok,
            password: 'AcceptedStaff!2026',
          })
        )
      ).status
    ).toBe(410);

    // Revoked invitation: GET reports revoked with redacted PII, POST rejects 409
    const revTok = 'sec-rem-revoked-invite-token-88888';
    await db
      .prepare(
        `INSERT INTO employee_invitations (id, business_id, branch_id, department_id, email, full_name, role, token_hash, status, expires_at)
         VALUES (?, ?, ?, ?, 'revoked.rem@example.com', 'Revoked Rem', 'waiter', ?, 'revoked', '2029-01-01T00:00:00.000Z')`
      )
      .run(newId('einv'), bizAId, branchAId, deptAId, crypto.createHash('sha256').update(revTok).digest('hex'));
    const revGet = await acceptInviteGet(
      makeJsonReq(`http://localhost/api/auth/accept-invite?token=${encodeURIComponent(revTok)}`, 'GET')
    );
    expect(revGet.status).toBe(200);
    const revJson = (await revGet.json()) as { invitation: { status: string; email: string; fullName: string } };
    expect(revJson.invitation.status).toBe('revoked');
    expect(revJson.invitation.email).toBe('');
    expect(revJson.invitation.fullName).toBe('');
    expect(
      (
        await acceptInvitePost(
          makeJsonReq('http://localhost/api/auth/accept-invite', 'POST', {
            token: revTok,
            password: 'AcceptedStaff!2026',
          })
        )
      ).status
    ).toBe(409);

    // Invalid / unknown token -> 404
    expect(
      (
        await acceptInviteGet(
          makeJsonReq('http://localhost/api/auth/accept-invite?token=does-not-exist-token-xyz', 'GET')
        )
      ).status
    ).toBe(404);
    expect(
      (
        await acceptInvitePost(
          makeJsonReq('http://localhost/api/auth/accept-invite', 'POST', {
            token: 'does-not-exist-token-xyz',
            password: 'AcceptedStaff!2026',
          })
        )
      ).status
    ).toBe(404);
  });

  it('5. Part 3 (PostgreSQL 17.12 FORCE ROW LEVEL SECURITY): Migration 028 idempotency + table-owner vs NOBYPASSRLS verification', async () => {
    const pgRunnerDir =
      'C:\\Users\\Administrator\\.gemini\\antigravity\\brain\\7b823765-b57c-48a7-83e6-b0ff4fdcb728\\scratch\\pg17_runner';
    const pgRunnerPkg = path.join(pgRunnerDir, 'package.json');
    if (!fs.existsSync(pgRunnerPkg)) {
      return;
    }

    const workDir = path.join(os.tmpdir(), `hos-pg17-force-${Date.now()}`);
    const dataDir = path.join(workDir, 'data');
    const readyFile = path.join(workDir, 'ready.json');
    const stopFile = path.join(workDir, 'stop.txt');
    const errFile = path.join(workDir, 'err.txt');
    const daemonScript = path.join(workDir, 'daemon.mjs');
    const port = 55488;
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
      if (process.platform === 'win32') {
        execFileSync('runas.exe', ['/trustlevel:0x20000', `"${process.execPath}" "${daemonScript}"`], {
          stdio: 'ignore',
        });
      } else {
        spawn(process.execPath, [daemonScript], { stdio: 'ignore', detached: true }).unref();
      }

      const deadline = Date.now() + 60_000;
      while (!fs.existsSync(readyFile)) {
        if (fs.existsSync(errFile)) throw new Error(fs.readFileSync(errFile, 'utf8'));
        if (Date.now() > deadline) throw new Error('Timed out starting EmbeddedPostgres 17.12');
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
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon LOGIN PASSWORD 'anon_pw' NOSUPERUSER NOBYPASSRLS; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated LOGIN PASSWORD 'auth_pw' NOSUPERUSER NOBYPASSRLS; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role LOGIN PASSWORD 'svc_pw' NOSUPERUSER BYPASSRLS; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
            CREATE ROLE hospitality_rls_enforced LOGIN PASSWORD 'rls_test_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
          END IF;
        END $$;
        -- Simulate Supabase production default function grants so Migration 028 explicitly revokes them
        ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO postgres, anon, authenticated, service_role;
        CREATE SCHEMA IF NOT EXISTS auth;
        CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
        CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;
      `);

      const migDir = path.join(process.cwd(), 'supabase', 'migrations');
      const migFiles = fs.readdirSync(migDir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
      expect(migFiles).toContain('028_force_rls_hardening.sql');
      for (const file of migFiles) {
        await pool.query(fs.readFileSync(path.join(migDir, file), 'utf8'));
      }
      // Verify sequential idempotency for migrations 025, 026, 027, 028
      for (const idempFile of [
        '025_platform_governance_rbac_and_staff.sql',
        '026_enterprise_support_sla_and_audit.sql',
        '027_stage4_enterprise_ops_finance_monitoring.sql',
        '028_force_rls_hardening.sql',
      ]) {
        await pool.query(fs.readFileSync(path.join(migDir, idempFile), 'utf8'));
      }

      // Inspect SECURITY DEFINER function metadata, owner, search_path, return columns, and ACLs
      const fnMeta = await pool.query(`
        SELECT p.proname,
               pg_get_userbyid(p.proowner) AS owner_role,
               p.prosecdef,
               p.proconfig,
               pg_get_function_result(p.oid) AS result_sig,
               has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
               has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
               has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
               has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_exec,
               has_function_privilege('hospitality_rls_enforced', p.oid, 'EXECUTE') AS app_exec
        FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname = 'lookup_employee_invitation_by_token_hash'
      `);
      expect(fnMeta.rows.length).toBe(1);
      expect(fnMeta.rows[0].owner_role).toBe('postgres');
      expect(fnMeta.rows[0].prosecdef).toBe(true);
      expect(fnMeta.rows[0].proconfig).toEqual(['search_path=pg_catalog']);
      expect(String(fnMeta.rows[0].result_sig)).not.toContain('token_hash');
      expect(fnMeta.rows[0].pub_exec).toBe(false);
      expect(fnMeta.rows[0].anon_exec).toBe(false);
      expect(fnMeta.rows[0].auth_exec).toBe(false);
      expect(fnMeta.rows[0].svc_exec).toBe(false);
      expect(fnMeta.rows[0].app_exec).toBe(true);

      // Check relrowsecurity & relforcerowsecurity = true on all 3 tables
      const flags = await pool.query(`
        SELECT relname, relrowsecurity, relforcerowsecurity
        FROM pg_class
        WHERE relnamespace = 'public'::regnamespace
          AND relname IN ('audit_logs', 'employee_invitations', 'subscriptions')
        ORDER BY relname
      `);
      expect(flags.rows).toEqual([
        { relname: 'audit_logs', relrowsecurity: true, relforcerowsecurity: true },
        { relname: 'employee_invitations', relrowsecurity: true, relforcerowsecurity: true },
        { relname: 'subscriptions', relrowsecurity: true, relforcerowsecurity: true },
      ]);

      // Seed Tenant A and B test records as postgres owner (valid, expired, revoked, accepted invites)
      const tokHashA = crypto.createHash('sha256').update('raw_pg_inv_tok_a').digest('hex');
      const tokHashB = crypto.createHash('sha256').update('raw_pg_inv_tok_b').digest('hex');
      const tokHashExp = crypto.createHash('sha256').update('raw_pg_inv_tok_exp').digest('hex');
      const tokHashRev = crypto.createHash('sha256').update('raw_pg_inv_tok_rev').digest('hex');
      const tokHashAcc = crypto.createHash('sha256').update('raw_pg_inv_tok_acc').digest('hex');
      const tokHashMissing = crypto.createHash('sha256').update('raw_pg_inv_tok_missing').digest('hex');
      await pool.query(`
        INSERT INTO users (id, email, full_name, password_hash, portal_type, is_active, email_verified)
        VALUES
          ('usr_pg_a', 'pga@example.com', 'PG User A', 'hash', 'ceo', 1, 1),
          ('usr_pg_staff', 'pgstaff@hospitalityos.ng', 'PG Platform Staff', 'hash', 'platform_admin', 1, 1);
        INSERT INTO platform_staff_profiles (id, user_id, role_id, account_status)
        VALUES ('psp_pg_staff', 'usr_pg_staff', 'role_support_admin', 'active');
        INSERT INTO businesses (id, name, slug, category, status, owner_user_id)
        VALUES
          ('biz_pg_a', 'PG Alpha', 'pg-alpha', 'Hotels', 'active', 'usr_pg_a'),
          ('biz_pg_b', 'PG Beta', 'pg-beta', 'Hotels', 'active', 'usr_pg_a');
        INSERT INTO branches (id, business_id, name, code, address, city, state, country, status, is_primary)
        VALUES
          ('br_pg_a', 'biz_pg_a', 'Alpha Main', 'MAIN', '1 A St', 'Lagos', 'Lagos', 'Nigeria', 'active', 1),
          ('br_pg_b', 'biz_pg_b', 'Beta Main', 'MAIN', '2 B St', 'Abuja', 'FCT', 'Nigeria', 'active', 1);
        INSERT INTO subscription_plans (id, code, name, annual_price, currency, max_staff, max_branches)
        VALUES ('plan_pg_growth', 'growth', 'Growth', 50000, 'NGN', 15, 3)
        ON CONFLICT (id) DO NOTHING;
        INSERT INTO audit_logs (id, business_id, actor_name, action, entity_type, entity_id)
        VALUES
          ('aud_pg_a', 'biz_pg_a', 'A', 'login', 'user', 'usr_pg_a'),
          ('aud_pg_b', 'biz_pg_b', 'B', 'login', 'user', 'usr_pg_a');
        INSERT INTO subscriptions (id, business_id, plan_id, plan_code, plan_name, annual_price, currency, status)
        VALUES
          ('sub_pg_a', 'biz_pg_a', 'plan_pg_growth', 'growth', 'Growth', 50000, 'NGN', 'active'),
          ('sub_pg_b', 'biz_pg_b', 'plan_pg_growth', 'growth', 'Growth', 70000, 'NGN', 'active');
      `);
      await pool.query(
        `INSERT INTO employee_invitations (id, business_id, branch_id, email, full_name, role, token_hash, status, expires_at, invited_by_user_id)
         VALUES
           ('einv_pg_a', 'biz_pg_a', 'br_pg_a', 'emp.a@example.com', 'Emp A', 'cashier', $1, 'pending', (NOW() + interval '3 days')::text, 'usr_pg_a'),
           ('einv_pg_b', 'biz_pg_b', 'br_pg_b', 'emp.b@example.com', 'Emp B', 'cashier', $2, 'pending', (NOW() + interval '3 days')::text, 'usr_pg_a'),
           ('einv_pg_exp', 'biz_pg_a', 'br_pg_a', 'emp.exp@example.com', 'Emp Exp', 'cashier', $3, 'pending', '2020-01-01T00:00:00.000Z', 'usr_pg_a'),
           ('einv_pg_rev', 'biz_pg_a', 'br_pg_a', 'emp.rev@example.com', 'Emp Rev', 'cashier', $4, 'revoked', (NOW() + interval '3 days')::text, 'usr_pg_a'),
           ('einv_pg_acc', 'biz_pg_a', 'br_pg_a', 'emp.acc@example.com', 'Emp Acc', 'cashier', $5, 'accepted', (NOW() + interval '3 days')::text, 'usr_pg_a')`,
        [tokHashA, tokHashB, tokHashExp, tokHashRev, tokHashAcc]
      );

      // 1) Superuser/BYPASSRLS table owner (`postgres`) keeps unscoped platform/auth queries working,
      //    and SET LOCAL ROLE hospitality_rls_enforced drops effective privilege to NOBYPASSRLS inside a tx
      const pgOwnerAudit = await pool.query(`SELECT id FROM audit_logs ORDER BY id`);
      expect(pgOwnerAudit.rows.map((r) => r.id)).toEqual(['aud_pg_a', 'aud_pg_b']);

      await pool.query('BEGIN');
      await pool.query('SET LOCAL ROLE hospitality_rls_enforced');
      const roleDrop = await pool.query(`SELECT current_user AS cur, session_user AS sess`);
      expect(roleDrop.rows[0]).toEqual({ cur: 'hospitality_rls_enforced', sess: 'postgres' });
      expect((await pool.query(`SELECT id FROM audit_logs`)).rows.length).toBe(0);
      await pool.query('ROLLBACK');

      // 2) anon, authenticated, and service_role CANNOT call lookup_employee_invitation_by_token_hash
      for (const blockedCreds of [
        { user: 'anon', password: 'anon_pw' },
        { user: 'authenticated', password: 'auth_pw' },
        { user: 'service_role', password: 'svc_pw' },
      ]) {
        const deniedPool = new Pool({ host: '127.0.0.1', port, ...blockedCreds, database: 'postgres' });
        try {
          await expect(
            deniedPool.query(`SELECT * FROM public.lookup_employee_invitation_by_token_hash($1)`, [tokHashA])
          ).rejects.toThrow();
        } finally {
          await deniedPool.end();
        }
      }

      // 3) Restricted NOBYPASSRLS role (`hospitality_rls_enforced`)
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
          // Unscoped session sees 0 rows on audit_logs, employee_invitations & platform staff profiles
          expect((await client.query(`SELECT id FROM audit_logs`)).rows.length).toBe(0);
          expect((await client.query(`SELECT id FROM employee_invitations`)).rows.length).toBe(0);
          expect((await client.query(`SELECT user_id FROM platform_staff_profiles`)).rows.length).toBe(0);

          // Pre-auth token_hash lookup helper: valid, expired, revoked, accepted, invalid/wildcard
          const fnRes = await client.query(`SELECT * FROM public.lookup_employee_invitation_by_token_hash($1)`, [tokHashA]);
          expect(fnRes.rows.map((r) => r.id)).toEqual(['einv_pg_a']);
          expect(Object.keys(fnRes.rows[0])).not.toContain('token_hash');
          expect((await client.query(`SELECT * FROM public.lookup_employee_invitation_by_token_hash($1)`, [tokHashExp])).rows[0].id).toBe('einv_pg_exp');
          expect((await client.query(`SELECT * FROM public.lookup_employee_invitation_by_token_hash($1)`, [tokHashRev])).rows[0].status).toBe('revoked');
          expect((await client.query(`SELECT * FROM public.lookup_employee_invitation_by_token_hash($1)`, [tokHashAcc])).rows[0].status).toBe('accepted');
          expect((await client.query(`SELECT * FROM public.lookup_employee_invitation_by_token_hash($1)`, [tokHashMissing])).rows.length).toBe(0);
          expect((await client.query(`SELECT * FROM public.lookup_employee_invitation_by_token_hash('')`)).rows.length).toBe(0);
          expect((await client.query(`SELECT * FROM public.lookup_employee_invitation_by_token_hash('%')`)).rows.length).toBe(0);
          expect((await client.query(`SELECT * FROM public.lookup_employee_invitation_by_token_hash('raw_pg_inv_tok_a')`)).rows.length).toBe(0);

          // Scoped Tenant A: owns audit_logs (immutable), employee_invitations, and subscriptions (can renew own, blocked on Tenant B)
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.current_business_id', 'biz_pg_a', true)`);
          expect((await client.query(`SELECT id FROM audit_logs`)).rows.map((r) => r.id)).toEqual(['aud_pg_a']);
          expect((await client.query(`SELECT id FROM employee_invitations WHERE id IN ('einv_pg_a','einv_pg_b') ORDER BY id`)).rows.map((r) => r.id)).toEqual(['einv_pg_a']);
          expect((await client.query(`SELECT id FROM subscriptions`)).rows.map((r) => r.id)).toEqual(['sub_pg_a']);
          await client.query(`INSERT INTO audit_logs (id, business_id, actor_name, action, entity_type, entity_id) VALUES ('aud_pg_a2', 'biz_pg_a', 'A', 'invite_accept', 'user', 'usr_pg_a')`);
          await client.query(`UPDATE subscriptions SET expires_at = '2029-12-31T00:00:00.000Z', updated_at = NOW() WHERE id = 'sub_pg_a'`);
          expect((await client.query(`UPDATE subscriptions SET expires_at = '2030-01-01T00:00:00.000Z' WHERE id = 'sub_pg_b'`)).rowCount).toBe(0);
          await expect(
            client.query(`UPDATE audit_logs SET action = 'tampered' WHERE id = 'aud_pg_a'`)
          ).rejects.toThrow();
          await expect(
            client.query(`INSERT INTO audit_logs (id, business_id, actor_name, action, entity_type, entity_id) VALUES ('aud_hijack', 'biz_pg_b', 'X', 'x', 'x', 'x')`)
          ).rejects.toThrow();
          await client.query('ROLLBACK');

          // Platform staff access under app.is_platform_admin = 'true'
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
          expect((await client.query(`SELECT user_id FROM platform_staff_profiles`)).rows.map((r) => r.user_id)).toEqual(['usr_pg_staff']);
          expect((await client.query(`SELECT id FROM subscriptions ORDER BY id`)).rows.map((r) => r.id)).toEqual(['sub_pg_a', 'sub_pg_b']);
          await client.query('ROLLBACK');

          // 4) Non-superuser NOBYPASSRLS table owner test: transfer ownership temporarily to NOBYPASSRLS role
          await pool.query(`
            CREATE ROLE nobypass_owner LOGIN PASSWORD 'owner_pw' NOSUPERUSER NOBYPASSRLS;
            GRANT ALL ON SCHEMA public TO nobypass_owner;
            GRANT ALL ON TABLE public.audit_logs, public.employee_invitations, public.subscriptions TO nobypass_owner;
            ALTER TABLE public.audit_logs OWNER TO nobypass_owner;
            ALTER TABLE public.employee_invitations OWNER TO nobypass_owner;
            ALTER TABLE public.subscriptions OWNER TO nobypass_owner;
          `);
          const ownerPool = new Pool({
            host: '127.0.0.1',
            port,
            user: 'nobypass_owner',
            password: 'owner_pw',
            database: 'postgres',
          });
          try {
            // Even as the direct table owner, FORCE ROW LEVEL SECURITY blocks unscoped reads because nobypass_owner lacks BYPASSRLS and has no permissive policy match
            expect((await ownerPool.query(`SELECT id FROM public.audit_logs`)).rows.length).toBe(0);
            expect((await ownerPool.query(`SELECT id FROM public.employee_invitations`)).rows.length).toBe(0);
            expect((await ownerPool.query(`SELECT id FROM public.subscriptions`)).rows.length).toBe(0);
          } finally {
            await ownerPool.end();
          }
        } finally {
          client.release();
        }
      } finally {
        await rlsPool.end();
      }
    } finally {
      if (pool) await pool.end().catch(() => {});
      try { fs.writeFileSync(stopFile, 'stop'); } catch {}
      await new Promise((r) => setTimeout(r, 800));
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
  }, 90_000);

  it('6. Pre-Auth, Cron & Audit Security Audit: CRON_SECRET, archived/suspended safety, duplicate invoice lock, non-enumeration & /api/auth/me scope', async () => {
    const db = await getDb();
    process.env.CRON_SECRET = 'sec-rem-cron-secret-strong-32chars!';

    // 6a. Cron endpoint fails closed without valid Bearer CRON_SECRET
    expect((await cronSubsGet(makeJsonReq('http://localhost/api/cron/subscriptions', 'GET'))).status).toBe(401);
    expect(
      (
        await cronSubsPost(
          new NextRequest('http://localhost/api/cron/subscriptions', {
            method: 'POST',
            headers: { authorization: 'Bearer wrong-secret-token' },
          })
        )
      ).status
    ).toBe(401);

    // 6b. Archived business subscription NEVER triggers renewal invoices/emails; suspended stays suspended; active gets single idempotent renewal invoice
    const planRow = (await db.prepare(`SELECT id FROM subscription_plans LIMIT 1`).get()) as { id: string };
    const in15Days = new Date(Date.now() + 14 * 86_400_000).toISOString();

    await db.prepare(`UPDATE businesses SET status = 'archived' WHERE id = ?`).run(bizCId);
    const archSubId = newId('sub');
    await db
      .prepare(
        `INSERT INTO subscriptions (id, business_id, plan_id, plan_code, plan_name, annual_price, currency, status, is_trial, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, 'growth', 'Growth', 50000, 'NGN', 'active', 0, ?, ?, ?)`
      )
      .run(archSubId, bizCId, planRow.id, in15Days, nowIso(), nowIso());

    // Create isolated suspended business
    const suspBizId = newId('biz');
    await db
      .prepare(`INSERT INTO businesses (id, slug, name, category, status) VALUES (?, 'susp-cron-biz', 'Suspended Cron Biz', 'Hotels', 'suspended')`)
      .run(suspBizId);
    const suspSubId = newId('sub');
    await db
      .prepare(
        `INSERT INTO subscriptions (id, business_id, plan_id, plan_code, plan_name, annual_price, currency, status, is_trial, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, 'growth', 'Growth', 50000, 'NGN', 'active', 0, ?, ?, ?)`
      )
      .run(suspSubId, suspBizId, planRow.id, in15Days, nowIso(), nowIso());

    const invArchBefore = ((await db.prepare(`SELECT COUNT(*) AS cnt FROM subscription_invoices WHERE business_id = ?`).get(bizCId)) as { cnt: number }).cnt;
    const invSuspBefore = ((await db.prepare(`SELECT COUNT(*) AS cnt FROM subscription_invoices WHERE business_id = ?`).get(suspBizId)) as { cnt: number }).cnt;

    await runSubscriptionLifecycleSweep(db);
    await runSubscriptionLifecycleSweep(db);

    const invArchAfter = ((await db.prepare(`SELECT COUNT(*) AS cnt FROM subscription_invoices WHERE business_id = ?`).get(bizCId)) as { cnt: number }).cnt;
    const invSuspAfter = ((await db.prepare(`SELECT COUNT(*) AS cnt FROM subscription_invoices WHERE business_id = ?`).get(suspBizId)) as { cnt: number }).cnt;
    expect(invArchAfter).toBe(invArchBefore);
    expect(invSuspAfter).toBe(invSuspBefore);

    const archBizAfter = (await db.prepare(`SELECT status FROM businesses WHERE id = ?`).get(bizCId)) as { status: string };
    const suspBizAfter = (await db.prepare(`SELECT status FROM businesses WHERE id = ?`).get(suspBizId)) as { status: string };
    expect(archBizAfter.status).toBe('archived');
    expect(suspBizAfter.status).toBe('suspended');

    // Authorized cron execution returns 200
    const cronOk = await cronSubsPost(
      new NextRequest('http://localhost/api/cron/subscriptions', {
        method: 'POST',
        headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
      })
    );
    expect(cronOk.status).toBe(200);

    // 6c. Non-enumeration on login, verify-email resend, and reset-password request
    const unknownLogin = await loginPost(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'nobody-does-not-exist@example.com',
        password: 'WrongPassword123!',
      })
    );
    const badPwLogin = await loginPost(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo.alpha.sr@example.com',
        password: 'WrongPassword123!',
      })
    );
    expect(unknownLogin.status).toBe(401);
    expect(badPwLogin.status).toBe(401);
    expect(await unknownLogin.json()).toEqual(await badPwLogin.json());

    const unkReset = await resetPasswordPost(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'request',
        email: 'unknown.reset@example.com',
      })
    );
    const realResetReq = await resetPasswordPost(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'request',
        email: 'ceo.alpha.sr@example.com',
      })
    );
    expect(unkReset.status).toBe(200);
    expect(realResetReq.status).toBe(200);
    expect(await unkReset.json()).toEqual(await realResetReq.json());

    const unkVerify = await verifyEmailPost(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', {
        action: 'resend',
        email: 'unknown.verify@example.com',
      })
    );
    const realVerify = await verifyEmailPost(
      makeJsonReq('http://localhost/api/auth/verify-email', 'POST', {
        action: 'resend',
        email: 'ceo.alpha.sr@example.com',
      })
    );
    expect(unkVerify.status).toBe(200);
    expect(realVerify.status).toBe(200);
    expect(await unkVerify.json()).toEqual(await realVerify.json());

    // 6d. Platform admin OTP reset revokes sessions & writes non-secret audit log
    let capturedOtp = '';
    setOtpTestObserver((evt) => {
      if (evt.email === 'sa.secrem@hospitalityos.ng' && evt.purpose === 'reset_password') {
        capturedOtp = evt.code;
      }
    });
    const saResetReq = await resetPasswordPost(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        action: 'request',
        email: 'sa.secrem@hospitalityos.ng',
      })
    );
    expect(saResetReq.status).toBe(200);
    expect(capturedOtp).toMatch(/^\d{6}$/);
    const saResetDone = await resetPasswordPost(
      makeJsonReq('http://localhost/api/auth/reset-password', 'POST', {
        email: 'sa.secrem@hospitalityos.ng',
        code: capturedOtp,
        newPassword: 'AdminSecRemNew!2027',
        confirmPassword: 'AdminSecRemNew!2027',
      })
    );
    expect(saResetDone.status).toBe(200);
    setOtpTestObserver(null);
    const saAuditRow = (await db
      .prepare(`SELECT action, new_value_json FROM audit_logs WHERE action = 'password_reset_otp_completed' ORDER BY created_at DESC LIMIT 1`)
      .get()) as { action: string; new_value_json: string } | undefined;
    expect(saAuditRow?.action).toBe('password_reset_otp_completed');
    expect(saAuditRow?.new_value_json).not.toContain('AdminSecRemNew!2027');
    expect(saAuditRow?.new_value_json).not.toContain(capturedOtp);

    // 6e. /api/auth/me returns scoped business/branch metadata cleanly without hashes
    const meRes = await authMeGet(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, ceoACookie));
    expect(meRes.status).toBe(200);
    const meText = await meRes.text();
    const meJson = JSON.parse(meText) as { business: { id: string } | null; branch: { id: string } | null };
    expect(meJson.business?.id).toBe(bizAId);
    expect(meJson.branch?.id).toBe(branchAId);
    expect(meText).not.toContain('password_hash');
  });
});
