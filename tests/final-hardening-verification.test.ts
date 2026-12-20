import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-hardening-verify-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.CRON_SECRET = 'hardening_verify_cron_secret_1234567890';
process.env.AUTH_SECRET = 'hardening_verify_auth_secret_strong_0123456789abcdef';
process.env.PAYMENT_ENCRYPTION_KEY = 'hardening_verify_enc_secret_strong_0123456789abcdef';

import { closeDbForTest, getDb } from '@/lib/db/client';
import { ensureGnvPlatformBaseline, seedDevelopmentDemoData } from '@/lib/db/seed';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { BRAND_ASSETS } from '@/lib/brand/assets';
import { evaluateProductionReadiness } from '@/lib/config/production-readiness';
import { queryPublicBusinesses } from '@/lib/domain/public-directory';
import { emitBusinessEvent, getRealtimeTopicForBusiness, getRealtimeTopicForDepartment } from '@/lib/events/bus';
import { encryptSecret } from '@/lib/auth/crypto';
import { getSupabaseStorageRuntimeConfig, inspectImageMagicBytes } from '@/lib/storage/media';
import { GET as realtimeTokenGet } from '@/app/api/realtime/token/route';
import { POST as emailWebhookPost } from '@/app/api/webhooks/email/[provider]/route';
import { POST as businessWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';
import { POST as registerBusinessPost } from '@/app/api/businesses/register/route';
import { POST as verifyEmailPost } from '@/app/api/auth/verify-email/route';
import { POST as loginPost } from '@/app/api/auth/login/route';
import { GET as managerOverviewGet } from '@/app/api/manager/overview/route';
import { setOtpTestObserver } from '@/lib/auth/otp';
import { POST as uploadPost } from '@/app/api/upload/route';
import { GET as uploadedFileGet } from '@/app/api/uploads/[filename]/route';
import { handleApiError } from '@/lib/utils/format';

const SAMPLE_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function buildSvixSigHeader(secret: string, svixId: string, svixTs: string, rawBody: string): string {
  const rawSec = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const sig = crypto
    .createHmac('sha256', Buffer.from(rawSec, 'base64'))
    .update(`${svixId}.${svixTs}.${rawBody}`)
    .digest('base64');
  return `v1,${sig}`;
}

describe('HOSPITALITY OS — Final Hardening Verification Suite', () => {
  let ceoCookie = '';
  let waiterCookie = '';
  let otherBizCookie = '';
  let businessId = '';
  let waiterDeptId = '';
  let kitchenDeptId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);
    await seedDevelopmentDemoData();

    const bizList = (await db.prepare(`SELECT id FROM businesses ORDER BY id LIMIT 2`).all()) as Array<{
      id: string;
    }>;
    businessId = bizList[0].id;
    const otherBizId = bizList[1].id;
    const br = (await db.prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`).get(businessId)) as {
      id: string;
    };
    const otherBr = (await db.prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`).get(otherBizId)) as {
      id: string;
    };

    const depts = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ?`)
      .all(businessId)) as Array<{ id: string; type: string }>;
    waiterDeptId = depts.find((d) => d.type !== 'kitchen')?.id || depts[0].id;
    kitchenDeptId = depts.find((d) => d.type === 'kitchen')?.id || depts[depts.length - 1].id;

    const ceoUserId = `usr_ceo_${Date.now()}`;
    await db
      .prepare(
        `INSERT INTO users (id, email, full_name, portal_type, password_hash, email_verified, is_active)
         VALUES (?, ?, 'Audit CEO', 'ceo', 'hash', 1, 1)`
      )
      .run(ceoUserId, `audit_ceo_${Date.now()}@example.com`);
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, role, employee_code, status)
         VALUES (?, ?, ?, ?, 'ceo', ?, 'active')`
      )
      .run(`emp_ceo_${Date.now()}`, ceoUserId, businessId, br.id, `CEO-${Date.now()}`);
    const ceoSess = await createUserSession({
      userId: ceoUserId,
      businessId,
      branchId: br.id,
    });
    ceoCookie = ceoSess.signedCookie;

    const waiterUserId = `usr_waiter_${Date.now()}`;
    await db
      .prepare(
        `INSERT INTO users (id, email, full_name, portal_type, password_hash, email_verified, is_active)
         VALUES (?, ?, 'Audit Waiter', 'staff', 'hash', 1, 1)`
      )
      .run(waiterUserId, `audit_waiter_${Date.now()}@example.com`);
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, status)
         VALUES (?, ?, ?, ?, ?, 'waiter', ?, 'active')`
      )
      .run(`emp_waiter_${Date.now()}`, waiterUserId, businessId, br.id, waiterDeptId, `WTR-${Date.now()}`);
    const waiterSess = await createUserSession({
      userId: waiterUserId,
      businessId,
      branchId: br.id,
    });
    waiterCookie = waiterSess.signedCookie;

    // Second isolated business CEO
    const otherUserId = `usr_other_${Date.now()}`;
    await db
      .prepare(
        `INSERT INTO users (id, email, full_name, portal_type, password_hash, email_verified, is_active)
         VALUES (?, ?, 'Other CEO', 'ceo', 'hash', 1, 1)`
      )
      .run(otherUserId, `other_ceo_${Date.now()}@example.com`);
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, role, employee_code, status)
         VALUES (?, ?, ?, ?, 'ceo', ?, 'active')`
      )
      .run(`emp_other_${Date.now()}`, otherUserId, otherBizId, otherBr.id, `OCEO-${Date.now()}`);
    const otherSess = await createUserSession({
      userId: otherUserId,
      businessId: otherBizId,
      branchId: otherBr.id,
    });
    otherBizCookie = otherSess.signedCookie;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) {
      try {
        fs.unlinkSync(TEST_DB_PATH);
      } catch {
        // Ignore locked Windows WAL cleanup
      }
    }
  });

  it('1. Realtime token API requires auth, prevents cross-department access, and sets private cache headers', async () => {
    const unauthRes = await realtimeTokenGet(new NextRequest('http://localhost/api/realtime/token'));
    expect(unauthRes.status).toBe(401);

    const prevSbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://exampleproj.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon_public_test_key_only';
    try {
      const ceoRes = await realtimeTokenGet(
        new NextRequest('http://localhost/api/realtime/token', {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${ceoCookie}` },
        })
      );
      expect(ceoRes.status).toBe(200);
      expect(ceoRes.headers.get('cache-control')).toBe('no-store, private');
      const ceoBody = (await ceoRes.json()) as { enabled: boolean; topics: string[] };
      expect(ceoBody.enabled).toBe(true);
      expect(ceoBody.topics).toContain(getRealtimeTopicForBusiness(businessId));

      if (waiterDeptId !== kitchenDeptId) {
        const crossDeptRes = await realtimeTokenGet(
          new NextRequest(`http://localhost/api/realtime/token?departmentId=${encodeURIComponent(kitchenDeptId)}`, {
            headers: { cookie: `${SESSION_COOKIE_NAME}=${waiterCookie}` },
          })
        );
        expect(crossDeptRes.status).toBe(403);
      }

      const waiterRes = await realtimeTokenGet(
        new NextRequest('http://localhost/api/realtime/token', {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${waiterCookie}` },
        })
      );
      expect(waiterRes.status).toBe(200);
      const waiterBody = (await waiterRes.json()) as { topics: string[] };
      expect(waiterBody.topics).toContain(getRealtimeTopicForDepartment(businessId, waiterDeptId));
      expect(waiterBody.topics).not.toContain(getRealtimeTopicForBusiness(businessId));
    } finally {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevSbUrl;
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
  });

  it('2. Realtime broadcast emits ONLY non-PII invalidation signal to HMAC-signed topics', () => {
    const prevFlag = process.env.ENABLE_SUPABASE_REALTIME_IN_TESTS;
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.ENABLE_SUPABASE_REALTIME_IN_TESTS = 'true';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://exampleproj.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service_role_test_mock_key_123456';

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 202 }));

    try {
      emitBusinessEvent({
        type: 'payment',
        businessId,
        departmentId: waiterDeptId,
        customerId: 'cust_sensitive_123',
        reference: 'PAY-SECRET-REF',
        amount: 55000,
        summary: 'Paid by John Doe 08031234567 NIN 12345678901',
        timestamp: '2026-12-19T08:00:00.000Z',
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init] = fetchSpy.mock.calls[0];
      const sentJson = String(init?.body || '');
      expect(sentJson).not.toContain('John Doe');
      expect(sentJson).not.toContain('12345678901');
      expect(sentJson).not.toContain('PAY-SECRET-REF');
      expect(sentJson).not.toContain('cust_sensitive_123');
      expect(sentJson).toContain('"hasUpdate":true');
      expect(sentJson).toContain(getRealtimeTopicForBusiness(businessId));
    } finally {
      fetchSpy.mockRestore();
      process.env.ENABLE_SUPABASE_REALTIME_IN_TESTS = prevFlag;
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    }
  });

  it('3. Resend email webhook enforces Svix HMAC signature and deduplicates repeated deliveries', async () => {
    const prevSecret = process.env.RESEND_WEBHOOK_SECRET;
    const rawKey = Buffer.from('super-secret-resend-webhook-key-32bytes').toString('base64');
    process.env.RESEND_WEBHOOK_SECRET = `whsec_${rawKey}`;

    try {
      const payloadStr = JSON.stringify({
        type: 'email.delivered',
        data: { email_id: 're_msg_unique_9001', to: ['guest@hotel.com'] },
      });

      const badRes = await emailWebhookPost(
        new NextRequest('http://localhost/api/webhooks/email/resend', {
          method: 'POST',
          headers: {
            'svix-id': 'msg_1',
            'svix-timestamp': '1700000000',
            'svix-signature': 'v1,invalid_hmac_signature',
          },
          body: payloadStr,
        }),
        { params: Promise.resolve({ provider: 'resend' }) }
      );
      expect(badRes.status).toBe(401);

      const validSig = buildSvixSigHeader(process.env.RESEND_WEBHOOK_SECRET, 'msg_1', '1700000000', payloadStr);
      const firstRes = await emailWebhookPost(
        new NextRequest('http://localhost/api/webhooks/email/resend', {
          method: 'POST',
          headers: {
            'svix-id': 'msg_1',
            'svix-timestamp': '1700000000',
            'svix-signature': validSig,
          },
          body: payloadStr,
        }),
        { params: Promise.resolve({ provider: 'resend' }) }
      );
      expect(firstRes.status).toBe(200);
      const firstBody = (await firstRes.json()) as { ok: boolean; skippedDuplicate?: boolean };
      expect(firstBody.ok).toBe(true);
      expect(firstBody.skippedDuplicate).toBeFalsy();

      const dupRes = await emailWebhookPost(
        new NextRequest('http://localhost/api/webhooks/email/resend', {
          method: 'POST',
          headers: {
            'svix-id': 'msg_1',
            'svix-timestamp': '1700000000',
            'svix-signature': validSig,
          },
          body: payloadStr,
        }),
        { params: Promise.resolve({ provider: 'resend' }) }
      );
      expect(dupRes.status).toBe(200);
      const dupBody = (await dupRes.json()) as { ok: boolean; skippedDuplicate?: boolean };
      expect(dupBody.ok).toBe(true);
      expect(dupBody.skippedDuplicate).toBe(true);
    } finally {
      process.env.RESEND_WEBHOOK_SECRET = prevSecret;
    }
  });

  it('4. Storage honors BUSINESS_ASSETS_STORAGE_BUCKET, blocks SVG/traversal, and blocks cross-tenant private reads', async () => {
    expect(inspectImageMagicBytes(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toBeNull();
    expect(inspectImageMagicBytes(SAMPLE_PNG_BYTES)?.mimeType).toBe('image/png');

    const prevEnv = process.env.NODE_ENV;
    const prevBizBucket = process.env.BUSINESS_ASSETS_STORAGE_BUCKET;
    const prevSbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevSbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevFlag = process.env.ENABLE_SUPABASE_STORAGE_IN_TESTS;
    process.env.BUSINESS_ASSETS_STORAGE_BUCKET = 'business-assets-public';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://exampleproj.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service_role_test_mock_key_123456';
    process.env.ENABLE_SUPABASE_STORAGE_IN_TESTS = 'true';

    try {
      expect(getSupabaseStorageRuntimeConfig('public_asset')?.bucket).toBe('business-assets-public');
      expect(getSupabaseStorageRuntimeConfig('guest_id')?.bucket).toBe(
        process.env.GUEST_ID_STORAGE_BUCKET || 'guest-ids-private'
      );
      expect(getSupabaseStorageRuntimeConfig('private_doc')?.bucket).toBe(
        process.env.PRIVATE_DOCS_STORAGE_BUCKET || 'private-docs'
      );
    } finally {
      process.env.BUSINESS_ASSETS_STORAGE_BUCKET = prevBizBucket;
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevSbUrl;
      process.env.SUPABASE_SERVICE_ROLE_KEY = prevSbKey;
      process.env.ENABLE_SUPABASE_STORAGE_IN_TESTS = prevFlag;
      (process.env as Record<string, string | undefined>).NODE_ENV = prevEnv;
    }

    // Upload private file as Business A, then try reading as Business B
    const fd = new FormData();
    fd.append('file', new File([SAMPLE_PNG_BYTES], 'proof.png', { type: 'image/png' }));
    fd.append('purpose', 'transfer_proof');
    fd.append('visibility', 'private');

    const upRes = await uploadPost(
      new NextRequest('http://localhost/api/upload', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${ceoCookie}` },
        body: fd,
      })
    );
    expect(upRes.status).toBe(201);
    const upData = (await upRes.json()) as { signedUrl: string; filename: string };
    expect(upData.signedUrl).toContain('private=1');

    const crossTenantGet = await uploadedFileGet(
      new NextRequest(`http://localhost${upData.signedUrl}`, {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${otherBizCookie}` },
      }),
      { params: Promise.resolve({ filename: upData.filename }) }
    );
    expect(crossTenantGet.status).toBe(403);

    const traversalGet = await uploadedFileGet(
      new NextRequest('http://localhost/api/uploads/..%2F..%2Fsecret.txt'),
      { params: Promise.resolve({ filename: '..%2Fsecret.txt' }) }
    );
    expect(traversalGet.status).toBe(400);
  });

  it('5. Production readiness check rejects mismatched Paystack pk_test_ + sk_live_ keys and warns on whsec_ webhook prefix', () => {
    const prevPub = process.env.GNV_PAYSTACK_PUBLIC_KEY;
    const prevSec = process.env.GNV_PAYSTACK_SECRET_KEY;
    const prevWh = process.env.GNV_PAYSTACK_WEBHOOK_SECRET;
    const prevApp = process.env.NEXT_PUBLIC_APP_URL;
    process.env.GNV_PAYSTACK_PUBLIC_KEY = 'pk_test_placeholder';
    process.env.GNV_PAYSTACK_SECRET_KEY = 'sk_live_placeholder';
    process.env.GNV_PAYSTACK_WEBHOOK_SECRET = 'whsec_test_placeholder';
    process.env.NEXT_PUBLIC_APP_URL = 'https://hospitalityos.ng';

    try {
      const report = evaluateProductionReadiness();
      expect(report.checks.gnvSubscriptionGatewayConfigured).toBe(false);
      expect(report.verdict).toBe('NO_GO');
      expect(report.missingRequired.some((m) => m.includes('mode mismatch'))).toBe(true);
      expect(report.warnings.some((w) => w.includes('whsec_'))).toBe(true);
    } finally {
      if (prevPub === undefined) delete process.env.GNV_PAYSTACK_PUBLIC_KEY;
      else process.env.GNV_PAYSTACK_PUBLIC_KEY = prevPub;
      if (prevSec === undefined) delete process.env.GNV_PAYSTACK_SECRET_KEY;
      else process.env.GNV_PAYSTACK_SECRET_KEY = prevSec;
      if (prevWh === undefined) delete process.env.GNV_PAYSTACK_WEBHOOK_SECRET;
      else process.env.GNV_PAYSTACK_WEBHOOK_SECRET = prevWh;
      if (prevApp === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
      else process.env.NEXT_PUBLIC_APP_URL = prevApp;
    }
  });

  it('6. WebP brand assets are lightweight, public directory SSR helper works, and webhook blocks zero-amount/wrong-currency payloads', async () => {
    const wideWebpPath = path.resolve(process.cwd(), 'public', BRAND_ASSETS.wideLogoWebp.replace(/^\//, ''));
    const markWebpPath = path.resolve(process.cwd(), 'public', BRAND_ASSETS.iconMarkWebp.replace(/^\//, ''));
    expect(fs.existsSync(wideWebpPath)).toBe(true);
    expect(fs.existsSync(markWebpPath)).toBe(true);
    expect(fs.statSync(wideWebpPath).size).toBeLessThan(65_000);
    expect(fs.statSync(markWebpPath).size).toBeLessThan(20_000);

    const directory = await queryPublicBusinesses();
    expect(directory.length).toBeGreaterThanOrEqual(2);

    const db = await getDb();
    const br = (await db.prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`).get(businessId)) as {
      id: string;
    };
    const folioId = `fol_wh_${Date.now()}`;
    await db
      .prepare(
        `INSERT INTO customer_folios (id, folio_ref, business_id, branch_id, customer_name, status, total_charges, total_paid, balance_due)
         VALUES (?, ?, ?, ?, 'Webhook Guard Guest', 'open', 5000, 0, 5000)`
      )
      .run(folioId, `FOL-${Date.now()}`, businessId, br.id);

    const webhookSecret = 'whsec_test_biz_guard_123456';
    await db
      .prepare(
        `INSERT INTO payment_provider_configs (id, business_id, provider, public_key, secret_key_encrypted, webhook_secret_encrypted, is_enabled, mode, connection_status)
         VALUES (?, ?, 'paystack', 'pk_test_1', ?, ?, 1, 'test', 'verified')
         ON CONFLICT(business_id, provider) DO UPDATE SET webhook_secret_encrypted = excluded.webhook_secret_encrypted, is_enabled = 1`
      )
      .run(`cfg_${Date.now()}`, businessId, encryptSecret('sk_test_1'), encryptSecret(webhookSecret));

    const zeroAmtBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: `REF-ZERO-${Date.now()}`, amount: 0, currency: 'NGN', status: 'success', metadata: { businessId, folioId } },
    });
    const zeroSig = crypto.createHmac('sha512', webhookSecret).update(zeroAmtBody).digest('hex');
    const zeroRes = await businessWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': zeroSig },
        body: zeroAmtBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(zeroRes.status).toBe(400);

    const wrongCurrBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: `REF-USD-${Date.now()}`, amount: 500000, currency: 'USD', status: 'success', metadata: { businessId, folioId } },
    });
    const currSig = crypto.createHmac('sha512', webhookSecret).update(wrongCurrBody).digest('hex');
    const currRes = await businessWebhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': currSig },
        body: wrongCurrBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(currRes.status).toBe(400);
  });

  it('7. Business registration commits atomically, supports idempotent retry, rolls back on plan error, and classifies DB timeouts cleanly', async () => {
    const db = await getDb();

    // A. Transaction rollback on invalid planCode leaves ZERO orphaned business/CEO rows
    const rollbackEmail = `rollback_${Date.now()}@hotel.test`;
    const failRes = await registerBusinessPost(
      new NextRequest('http://localhost/api/businesses/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          businessName: 'Rollback Check Hotel',
          category: 'Hotels',
          address: '15 Ikoyi Road',
          city: 'Lagos',
          ownerName: 'Ada Rollback',
          ownerEmail: rollbackEmail,
          ownerPassword: 'Password123!',
          planCode: 'nonexistent_plan_rollback',
          requireEmailVerification: true,
        }),
      })
    );
    expect(failRes.status).toBe(404);
    expect(await db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(rollbackEmail)).toBeUndefined();
    expect(await db.prepare(`SELECT id FROM businesses WHERE name = ?`).get('Rollback Check Hotel')).toBeUndefined();

    // B. Atomic registration + batched departments/onboarding + idempotencyKey replay prevention
    const idemKey = `bizreg_idem_${Date.now()}`;
    const okEmail = `atomic_${Date.now()}@hotel.test`;
    const regPayload = {
      idempotencyKey: idemKey,
      businessName: 'Atomic Palm Resort',
      category: 'Hotels',
      address: '18 Victoria Island',
      city: 'Lagos',
      ownerName: 'Chidi Atomic',
      ownerEmail: okEmail,
      ownerPassword: 'Password123!',
      planCode: 'essential',
      requireEmailVerification: true,
    };

    const firstRes = await registerBusinessPost(
      new NextRequest('http://localhost/api/businesses/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-idempotency-key': idemKey },
        body: JSON.stringify(regPayload),
      })
    );
    expect(firstRes.status).toBe(201);
    const firstJson = (await firstRes.json()) as {
      business: { id: string; primaryBranchId: string };
      requiresEmailVerification: boolean;
      email: string;
    };
    expect(firstJson.requiresEmailVerification).toBe(true);
    expect(firstJson.business.id).toBeTruthy();

    // Verify all entities created consistently (departments, onboarding steps, email contact, OTP)
    const deptCnt = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM departments WHERE business_id = ?`)
      .get(firstJson.business.id)) as { cnt: number };
    expect(deptCnt.cnt).toBe(3);
    const obdCnt = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM business_onboarding_steps WHERE business_id = ?`)
      .get(firstJson.business.id)) as { cnt: number };
    expect(obdCnt.cnt).toBe(8);

    // Retry with identical idempotencyKey returns cached 201 without 409 or duplicate business
    const replayRes = await registerBusinessPost(
      new NextRequest('http://localhost/api/businesses/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-idempotency-key': idemKey },
        body: JSON.stringify(regPayload),
      })
    );
    expect(replayRes.status).toBe(201);
    const replayJson = (await replayRes.json()) as { idempotentReplay?: boolean; business: { id: string } };
    expect(replayJson.idempotentReplay).toBe(true);
    expect(replayJson.business.id).toBe(firstJson.business.id);

    const bizCount = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM businesses WHERE name = ?`)
      .get('Atomic Palm Resort')) as { cnt: number };
    expect(bizCount.cnt).toBe(1);

    // C. Connection timeout error classification returns clean HTTP 503
    const timeoutResp = handleApiError(new Error('Connection terminated due to connection timeout.'));
    expect(timeoutResp.status).toBe(503);
    const timeoutJson = (await timeoutResp.json()) as { code: string; error: string };
    expect(timeoutJson.code).toBe('DB_CONNECTION_TIMEOUT');
    expect(timeoutJson.error).toContain('timed out');
  });

  it('8. Staged registration tracks status, safely resumes unverified founders without duplicates, and isolates verified CEOs', async () => {
    const db = await getDb();
    let capturedOtp = '';
    setOtpTestObserver((ev) => {
      if (ev.purpose === 'verify_email') capturedOtp = ev.code;
    });

    try {
      const email = `resume_${Date.now()}@hotel.test`;
      const basePayload = {
        businessName: 'Resume Lagoon Suites',
        category: 'Hotels',
        address: '9Lekki Admiralty',
        city: 'Lagos',
        ownerName: 'Ngozi Resume',
        ownerEmail: email,
        ownerPassword: 'ResumePass123!',
        planCode: 'essential',
        requireEmailVerification: true,
      };

      const res1 = await registerBusinessPost(
        new NextRequest('http://localhost/api/businesses/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(basePayload),
        })
      );
      expect(res1.status).toBe(201);
      const j1 = (await res1.json()) as {
        business: { id: string };
        registrationStage: string;
      };
      expect(j1.registrationStage).toBe('otp_pending');
      expect(capturedOtp).toMatch(/^\d{6}$/);

      // Wrong password on unverified retry MUST be rejected 409 (prevent account hijack)
      const wrongPassRetry = await registerBusinessPost(
        new NextRequest('http://localhost/api/businesses/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...basePayload, ownerPassword: 'WrongPassword!' }),
        })
      );
      expect(wrongPassRetry.status).toBe(409);

      // Fresh browser tab retry (NO idempotencyKey) with matching password resumes cleanly
      const resumeRetry = await registerBusinessPost(
        new NextRequest('http://localhost/api/businesses/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(basePayload),
        })
      );
      expect(resumeRetry.status).toBe(201);
      const resumeJson = (await resumeRetry.json()) as {
        resumedRegistration?: boolean;
        business: { id: string };
      };
      expect(resumeJson.resumedRegistration).toBe(true);
      expect(resumeJson.business.id).toBe(j1.business.id);

      const bizCnt = (await db
        .prepare(`SELECT COUNT(*) AS cnt FROM businesses WHERE name = 'Resume Lagoon Suites'`)
        .get()) as { cnt: number };
      expect(bizCnt.cnt).toBe(1);

      // Verify OTP flips registration_stage to 'completed' and lets CEO log in
      const verRes = await verifyEmailPost(
        new NextRequest('http://localhost/api/auth/verify-email', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, code: capturedOtp }),
        })
      );
      expect(verRes.status).toBe(200);

      const stageRow = (await db
        .prepare(`SELECT registration_stage FROM businesses WHERE id = ?`)
        .get(j1.business.id)) as { registration_stage: string };
      expect(stageRow.registration_stage).toBe('completed');

      // Verified user cannot re-register duplicate even with valid password
      const dupAfterVerify = await registerBusinessPost(
        new NextRequest('http://localhost/api/businesses/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(basePayload),
        })
      );
      expect(dupAfterVerify.status).toBe(409);

      // CEO logs in and is isolated strictly to own business overview
      const loginRes = await loginPost(
        new NextRequest('http://localhost/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password: 'ResumePass123!' }),
        })
      );
      expect(loginRes.status).toBe(200);
      const ceoAuthCookie = loginRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';
      const overviewRes = await managerOverviewGet(
        new NextRequest(`http://localhost/api/manager/overview?businessId=${encodeURIComponent(businessId)}`, {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${ceoAuthCookie}` },
        })
      );
      if (overviewRes.status === 200) {
        const ov = (await overviewRes.json()) as { business?: { id: string } };
        expect(ov.business?.id).toBe(j1.business.id);
      } else {
        expect([402, 403]).toContain(overviewRes.status);
      }
    } finally {
      setOtpTestObserver(null);
    }
  });
});
