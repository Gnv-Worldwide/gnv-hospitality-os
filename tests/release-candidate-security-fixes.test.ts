import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-rc-fixes-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.CRON_SECRET = 'rc_fixes_cron_secret_1234567890';
process.env.GNV_PAYSTACK_SECRET_KEY = 'sk_test_gnv_rc_secret_key_012345';
process.env.GNV_PAYSTACK_WEBHOOK_SECRET = 'whsec_gnv_rc_secret_0123456789';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { computeTotpAtStep } from '@/lib/auth/totp';
import { MAX_GUEST_ID_JSON_REQUEST_BYTES, MAX_GUEST_ID_UPLOAD_BYTES } from '@/lib/utils/format';
import { initiateGnvSubscriptionGatewayPayment } from '@/lib/saas/subscriptions';
import { getSanitizedPlatformMonitoringOverview } from '@/lib/domain/platform-monitoring';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as managerSubPost } from '@/app/api/manager/subscription/route';
import { POST as platformMfaPost } from '@/app/api/auth/platform-mfa/route';
import { POST as subWebhookPost } from '@/app/api/webhooks/subscription/[provider]/route';
import { POST as superAdminEmailsPost } from '@/app/api/super-admin/emails/route';
import { POST as cronOrdersEscalationPost } from '@/app/api/cron/orders-escalation/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const PNG_HEADER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const PDF_HEADER = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n', 'ascii');
const MP4_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);

describe('HOSPITALITY OS — Release Candidate Security & Integrity Fixes', () => {
  let superAdminCookie = '';
  let bizId = '';
  let ceoUserId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest('superadmin@gnvworldwide.com', 'GnvSuperAdmin2027!');
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    const reg = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'RC Harbour Hotel',
        category: 'Hotels',
        businessEmail: 'info@rcharbour.test',
        phone: '+2348071112233',
        address: '8 Marina Road',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Chinedu Eze',
        ownerEmail: 'ceo@rcharbour.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const regJson = await reg.json();
    bizId = regJson.business.id;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@rcharbour.test'`).run();
    const u = (await db.prepare(`SELECT id FROM users WHERE LOWER(email) = 'ceo@rcharbour.test'`).get()) as { id: string };
    ceoUserId = u.id;
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('Blocks Platform MFA enroll_start secret rotation without verifying current TOTP code', async () => {
    // 1. Authenticated session WITHOUT currentTotpCode must fail closed (403)
    const noCodeRes = await platformMfaPost(
      makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', { action: 'enroll_start' }, superAdminCookie)
    );
    expect(noCodeRes.status).toBe(403);
    expect((await noCodeRes.json()).error).toMatch(/existing authenticator code/i);

    // 2. Wrong currentTotpCode must fail closed (403)
    const badCodeRes = await platformMfaPost(
      makeJsonReq(
        'http://localhost/api/auth/platform-mfa',
        'POST',
        { action: 'enroll_start', currentTotpCode: '000000' },
        superAdminCookie
      )
    );
    expect(badCodeRes.status).toBe(403);

    // 3. Provision a controlled future step / fresh secret via verify check on valid code
    const db = await getDb();
    const { decryptSecret } = await import('@/lib/auth/crypto');
    const cred = (await db
      .prepare(`SELECT totp_secret_encrypted, last_totp_step FROM platform_mfa_credentials WHERE user_id = 'usr_gnv_superadmin' LIMIT 1`)
      .get()) as { totp_secret_encrypted: string; last_totp_step: number | null };
    const secret = decryptSecret(cred.totp_secret_encrypted);
    const futureStep = Math.max(Math.floor(Date.now() / 30000), Number(cred.last_totp_step || 0) + 1);
    const validStep = Number(cred.last_totp_step || 0);
    // Ensure a valid current-window step passes when unused
    if (futureStep === Math.floor(Date.now() / 30000) && validStep < futureStep) {
      const code = computeTotpAtStep(secret, futureStep);
      const okRes = await platformMfaPost(
        makeJsonReq(
          'http://localhost/api/auth/platform-mfa',
          'POST',
          { action: 'enroll_start', currentTotpCode: code },
          superAdminCookie
        )
      );
      expect(okRes.status).toBe(200);
      const nextJson = await okRes.json();
      expect(nextJson.base32Secret).toBeTruthy();
      if (nextJson?.base32Secret) {
        const otpCode = computeTotpAtStep(String(nextJson.base32Secret), Math.floor(Date.now() / 30000));
        const confirmRes = await platformMfaPost(
          makeJsonReq(
            'http://localhost/api/auth/platform-mfa',
            'POST',
            { action: 'enroll_confirm', totpCode: otpCode },
            superAdminCookie
          )
        );
        expect(confirmRes.status).toBe(200);
      }
    }
  });

  it('Processes Paystack subscription refund webhook without ReferenceError, updates ledger/subscription/licence, and deduplicates replay', async () => {
    const db = await getDb();
    const ceoCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@rcharbour.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(ceoCookie).toBeTruthy();

    const originalFetch = globalThis.fetch;
    const txRef = `SUB-RC-${Date.now()}`;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          status: true,
          message: 'Authorization URL created',
          data: { authorization_url: 'https://checkout.paystack.com/rc-test', reference: txRef },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    let subRef = '';
    let subAmountMinor = 0;
    try {
      const invRes = await managerSubPost(
        makeJsonReq(
          'http://localhost/api/manager/subscription',
          'POST',
          { action: 'create_invoice', planCode: 'professional', billingAction: 'renewal' },
          ceoCookie
        )
      );
      expect(invRes.status).toBe(201);
      const invJson = await invRes.json();
      const invId = invJson.invoice.id;

      const subRes = await managerSubPost(
        makeJsonReq(
          'http://localhost/api/manager/subscription',
          'POST',
          { action: 'initiate_gateway', invoiceId: invId, provider: 'paystack' },
          ceoCookie
        )
      );
      expect(subRes.status).toBe(200);
      const subJson = await subRes.json();
      subRef = subJson.payment.paymentRef;
      subAmountMinor = Math.round(Number(subJson.payment.amount) * 100);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Settle payment first via charge.success webhook
    const settleBody = JSON.stringify({
      event: 'charge.success',
      data: {
        id: 10001,
        reference: subRef,
        status: 'success',
        amount: subAmountMinor,
        currency: 'NGN',
        metadata: { scope: 'gnv_subscription', businessId: bizId },
      },
    });
    const settleSig = crypto
      .createHmac('sha512', process.env.GNV_PAYSTACK_WEBHOOK_SECRET!)
      .update(settleBody)
      .digest('hex');

    const settleRes = await subWebhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': settleSig },
        body: settleBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(settleRes.status).toBe(200);

    // Trigger refund.processed webhook (previously threw ReferenceError: event is not defined)
    const refundBody = JSON.stringify({
      event: 'refund.processed',
      data: {
        id: 20002,
        reference: subRef,
        status: 'refunded',
        amount: subAmountMinor,
        currency: 'NGN',
        metadata: { scope: 'gnv_subscription', businessId: bizId },
      },
    });
    const refundSig = crypto
      .createHmac('sha512', process.env.GNV_PAYSTACK_WEBHOOK_SECRET!)
      .update(refundBody)
      .digest('hex');

    const refundRes = await subWebhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': refundSig },
        body: refundBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(refundRes.status).toBe(200);
    const refundJson = await refundRes.json();
    expect(refundJson.status).toBe('refunded');

    const payRow = (await db.prepare(`SELECT status FROM subscription_payments WHERE payment_ref = ?`).get(subRef)) as { status: string };
    expect(payRow.status).toBe('refunded');
    const subRow = (await db.prepare(`SELECT status FROM subscriptions WHERE business_id = ?`).get(bizId)) as { status: string };
    expect(subRow.status).toBe('cancelled');
    const licRow = (await db.prepare(`SELECT status FROM licences WHERE business_id = ?`).get(bizId)) as { status: string };
    expect(licRow.status).toBe('cancelled');
    const ledgerRow = (await db
      .prepare(`SELECT entry_type, amount FROM platform_subscription_ledger WHERE payment_ref = ? AND entry_type = 'refund'`)
      .get(subRef)) as { entry_type: string; amount: number };
    expect(ledgerRow.amount).toBeLessThan(0);

    // Replay returns deduplicated cleanly without double-writing refund ledger rows
    const replayRes = await subWebhookPost(
      new NextRequest('http://localhost/api/webhooks/subscription/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': refundSig },
        body: refundBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(replayRes.status).toBe(200);
    expect((await replayRes.json()).deduplicated).toBe(true);
    const refundLedgerCnt = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM platform_subscription_ledger WHERE payment_ref = ? AND entry_type = 'refund'`)
      .get(subRef)) as { cnt: number };
    expect(Number(refundLedgerCnt.cnt)).toBe(1);
  });

  it('Hardens Email Communication Centre attachments against SVG/video spoofs, > 3 MB Base64 & oversized JSON, and reconciles cron audit names', async () => {
    // 1. Disallow SVG & MP4 email attachments
    const svgRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'save_draft',
          title: 'Malicious SVG Test',
          subject: 'Notice',
          bodyHtml: '<p>Hello</p>',
          attachments: [
            {
              filename: 'payload.svg',
              contentBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64'),
              contentType: 'image/png',
            },
          ],
        },
        superAdminCookie
      )
    );
    expect(svgRes.status).toBe(400);

    const mp4Res = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'save_draft',
          title: 'Video Test',
          subject: 'Notice',
          bodyHtml: '<p>Hello</p>',
          attachments: [{ filename: 'clip.mp4', contentBase64: MP4_BYTES.toString('base64'), contentType: 'video/mp4' }],
        },
        superAdminCookie
      )
    );
    expect(mp4Res.status).toBe(400);

    // 2. Reject combined > 3 MB Base64 attachments & oversized > 4.45 MB JSON body
    const twoMbPdf = Buffer.concat([PDF_HEADER, Buffer.alloc(2 * 1024 * 1024 - PDF_HEADER.byteLength, 0)]).toString('base64');
    const overAggRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'save_draft',
          title: 'Oversized Email Attachments',
          subject: 'Notice',
          bodyHtml: '<p>Hello</p>',
          attachments: [
            { filename: 'part1.pdf', contentBase64: twoMbPdf, contentType: 'application/pdf' },
            { filename: 'part2.pdf', contentBase64: twoMbPdf, contentType: 'application/pdf' },
          ],
        },
        superAdminCookie
      )
    );
    expect([400, 413]).toContain(overAggRes.status);

    const overJsonRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'save_draft',
          title: 'Huge JSON',
          subject: 'Notice',
          bodyHtml: 'x'.repeat(MAX_GUEST_ID_JSON_REQUEST_BYTES + 200),
        },
        superAdminCookie
      )
    );
    expect(overJsonRes.status).toBe(413);

    // 3. Valid PNG + PDF under 3 MB passes cleanly
    const validRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'save_draft',
          title: 'Valid PDF & PNG Campaign',
          subject: 'Platform Maintenance Advisory',
          bodyHtml: '<p>Scheduled upgrade details attached.</p>',
          attachments: [
            { filename: 'flyer.png', contentBase64: PNG_HEADER.toString('base64'), contentType: 'image/png' },
            { filename: 'guide.pdf', contentBase64: PDF_HEADER.toString('base64'), contentType: 'application/pdf' },
          ],
        },
        superAdminCookie
      )
    );
    expect(validRes.status).toBe(201);

    // 4. Cron monitoring matches real audit actions after cron execution
    const escRes = await cronOrdersEscalationPost(
      new NextRequest('http://localhost/api/cron/orders-escalation', {
        method: 'POST',
        headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
      })
    );
    expect(escRes.status).toBe(200);

    const db = await getDb();
    const mon = await getSanitizedPlatformMonitoringOverview(db);
    const escJob = mon.subsystems.cronJobs.find((c) => c.key === 'orders-escalation');
    expect(escJob?.status).toBe('observed');
    expect(escJob?.lastRunAt).toBeTruthy();
  });
});
