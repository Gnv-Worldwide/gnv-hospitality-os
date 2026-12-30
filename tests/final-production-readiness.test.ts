import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-final-readiness-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.CRON_SECRET = 'final_readiness_cron_secret_1234567890';
process.env.AUTH_SECRET = 'final_readiness_auth_secret_strong_0123456789abcdef';
process.env.PAYMENT_ENCRYPTION_KEY = 'final_readiness_enc_secret_strong_0123456789abcdef';

import { closeDbForTest, getDb } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { evaluateProductionReadiness } from '@/lib/config/production-readiness';
import { saveGuestIdDocumentToPrivateStorage } from '@/lib/domain/guest-registration';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as authRegisterRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { POST as managerEmpPost } from '@/app/api/manager/employees/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { GET as folioDetailGet } from '@/app/api/accountant/folios/[id]/route';
import { PATCH as deptOrderStatusPatch } from '@/app/api/staff/orders/[id]/status/route';
import { POST as staffInvPost } from '@/app/api/staff/inventory/route';
import { POST as uploadPost } from '@/app/api/upload/route';
import { GET as healthGet } from '@/app/api/health/route';
import { GET as superAdminHealthGet } from '@/app/api/super-admin/health/route';
import * as shiftDomain from '@/lib/domain/shifts';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SAMPLE_PNG_BYTES = Buffer.from(SAMPLE_PNG_DATA_URL.split(',')[1], 'base64');

describe('HOSPITALITY OS — Final Security Hardening & Production Readiness', () => {
  let superAdminCookie = '';
  let bizAId = '';
  let bizABranchId = '';
  let bizACeoCookie = '';
  let bizAAccountantCookie = '';
  let bizAKitchenCookie = '';
  let barDeptId = '';
  let barProdId = '';
  let barDeptOrderId = '';
  let orderFolioId = '';

  let bizBCeoCookie = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    const rA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Transcorp Security Towers',
        category: 'Hotels',
        businessEmail: 'info@transcorpsec.test',
        phone: '+2348082221100',
        address: '1 Aguiyi Ironsi St',
        city: 'Abuja',
        state: 'FCT',
        country: 'Nigeria',
        ownerName: 'Uche Nnamdi',
        ownerEmail: 'ceo@transcorpsec.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jA = await rA.json();
    bizAId = jA.business.id;
    bizABranchId = jA.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@transcorpsec.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizAId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Final readiness audit' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizAId }) }
    );
    bizACeoCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@transcorpsec.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const kitDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND type = 'kitchen' LIMIT 1`)
      .get(bizAId)) as { id: string };
    const bDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND type = 'bar' LIMIT 1`)
      .get(bizAId)) as { id: string };
    barDeptId = bDept.id;

    await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Chef Musa',
          email: 'chef@transcorpsec.test',
          password: 'Password123!',
          role: 'kitchen',
          branchId: bizABranchId,
          departmentId: kitDept.id,
        },
        bizACeoCookie
      )
    );
    await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Grace Accountant',
          email: 'acc@transcorpsec.test',
          password: 'Password123!',
          role: 'accountant',
          branchId: bizABranchId,
          departmentId: kitDept.id,
        },
        bizACeoCookie
      )
    );

    const kitPreCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'chef@transcorpsec.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';
    bizAKitchenCookie =
      (
        await changePasswordRoute(
          makeJsonReq(
            'http://localhost/api/auth/change-password',
            'POST',
            { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
            kitPreCookie
          )
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const accPreCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'acc@transcorpsec.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';
    bizAAccountantCookie =
      (
        await changePasswordRoute(
          makeJsonReq(
            'http://localhost/api/auth/change-password',
            'POST',
            { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
            accPreCookie
          )
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    barProdId = 'prod_fr_bar_1';
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, purchase_price, selling_price, current_qty, is_available, is_active)
         VALUES (?, ?, ?, ?, 'Aged Malt Reserve', 'FR-MALT-01', 'beverage', 1500, 3500, 30, 1, 1)`
      )
      .run(barProdId, bizAId, bizABranchId, barDeptId);

    const custReg = await authRegisterRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Tolu Guest',
        email: 'tolu.final@example.com',
        phone: '+2348091212121',
        password: 'Password123!',
      })
    );
    const custCookie = custReg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    const ordRes = await customerOrdersPost(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          orderType: 'takeaway',
          paymentChoice: 'pay_at_business',
          items: [{ productId: barProdId, quantity: 1 }],
        },
        custCookie
      )
    );
    const ordJson = await ordRes.json();
    orderFolioId = ordJson.folioId;
    barDeptOrderId = ordJson.departmentOrders[0].id;

    // Business B
    const rB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Rival Crest Hotel',
        category: 'Hotels',
        businessEmail: 'info@rivalcrest.test',
        phone: '+2348085550000',
        address: '99 Ikoyi',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Kunle Rival',
        ownerEmail: 'ceo@rivalcrest.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jB = await rB.json();
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@rivalcrest.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${jB.business.id}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Cross-tenant folio test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: jB.business.id }) }
    );
    bizBCeoCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@rivalcrest.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.rmSync(TEST_DB_PATH, { force: true });
    } catch {
      // ignore
    }
  });

  it('1. Production mode refuses local ephemeral storage fallback with explicit 503 configuration error', async () => {
    const env = process.env as Record<string, string | undefined>;
    const origNodeEnv = env.NODE_ENV;
    const origPhase = env.NEXT_PHASE;
    const origSbUrl = env.NEXT_PUBLIC_SUPABASE_URL;
    const origSbKey = env.SUPABASE_SERVICE_ROLE_KEY;

    try {
      env.NODE_ENV = 'production';
      delete env.NEXT_PHASE;
      delete env.NEXT_PUBLIC_SUPABASE_URL;
      delete env.SUPABASE_SERVICE_ROLE_KEY;

      // /api/upload must fail closed 503 STORAGE_NOT_CONFIGURED (never silently write to local disk!)
      const fd = new FormData();
      fd.append('file', new Blob([SAMPLE_PNG_BYTES], { type: 'image/png' }), 'logo.png');
      const upRes = await uploadPost(
        new NextRequest('http://localhost/api/upload', {
          method: 'POST',
          headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
          body: fd,
        })
      );
      expect(upRes.status).toBe(503);
      expect((await upRes.json()).error).toMatch(/Supabase Storage|STORAGE_NOT_CONFIGURED/i);

      // Private guest ID storage must also fail closed in production without Supabase keys
      await expect(saveGuestIdDocumentToPrivateStorage(bizAId, SAMPLE_PNG_DATA_URL)).rejects.toThrow(/Supabase.*storage/i);
    } finally {
      if (origNodeEnv === undefined) delete env.NODE_ENV; else env.NODE_ENV = origNodeEnv;
      if (origPhase === undefined) delete env.NEXT_PHASE; else env.NEXT_PHASE = origPhase;
      if (origSbUrl === undefined) delete env.NEXT_PUBLIC_SUPABASE_URL; else env.NEXT_PUBLIC_SUPABASE_URL = origSbUrl;
      if (origSbKey === undefined) delete env.SUPABASE_SERVICE_ROLE_KEY; else env.SUPABASE_SERVICE_ROLE_KEY = origSbKey;
    }
  });

  it('2. Production mode persists uploads & private IDs to Supabase Storage when configured', async () => {
    const env = process.env as Record<string, string | undefined>;
    const origNodeEnv = env.NODE_ENV;
    const origPhase = env.NEXT_PHASE;
    const origSbUrl = env.NEXT_PUBLIC_SUPABASE_URL;
    const origSbKey = env.SUPABASE_SERVICE_ROLE_KEY;

    const uploadTargetsSeen: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/storage/v1/bucket/') && (!init || !init.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ id: 'bucket' }), { status: 200 });
      }
      if (url.includes('/storage/v1/object/sign/')) {
        return new Response(JSON.stringify({ signedURL: '/object/sign/guest-ids-private/signed-tok' }), { status: 200 });
      }
      if (url.includes('/storage/v1/object/')) {
        uploadTargetsSeen.push(url);
        return new Response(JSON.stringify({ Key: 'ok' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    try {
      env.NODE_ENV = 'production';
      delete env.NEXT_PHASE;
      env.NEXT_PUBLIC_SUPABASE_URL = 'https://demo-project.supabase.co';
      env.SUPABASE_SERVICE_ROLE_KEY = 'sb_service_role_prod_key_placeholder_12345';

      const fd = new FormData();
      fd.append('file', new Blob([SAMPLE_PNG_BYTES], { type: 'image/png' }), 'receipt.png');
      fd.append('purpose', 'transfer_proof');
      const privUp = await uploadPost(
        new NextRequest('http://localhost/api/upload', {
          method: 'POST',
          headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
          body: fd,
        })
      );
      expect(privUp.status).toBe(201);
      const pj = await privUp.json();
      expect(pj.provider).toBe('supabase_private');
      expect(pj.signedUrl).toContain('https://demo-project.supabase.co/storage/v1/object/sign/');

      const idSave = await saveGuestIdDocumentToPrivateStorage(bizAId, SAMPLE_PNG_DATA_URL);
      expect(idSave.provider).toBe('supabase_private');
      expect(uploadTargetsSeen.some((u) => u.includes('guest-ids-private'))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      if (origNodeEnv === undefined) delete env.NODE_ENV; else env.NODE_ENV = origNodeEnv;
      if (origPhase === undefined) delete env.NEXT_PHASE; else env.NEXT_PHASE = origPhase;
      if (origSbUrl === undefined) delete env.NEXT_PUBLIC_SUPABASE_URL; else env.NEXT_PUBLIC_SUPABASE_URL = origSbUrl;
      if (origSbKey === undefined) delete env.SUPABASE_SERVICE_ROLE_KEY; else env.SUPABASE_SERVICE_ROLE_KEY = origSbKey;
    }
  });

  it('3. Enforces RBAC on folios & blocks cross-tenant and cross-department staff operations', async () => {
    // Kitchen staff lacking billing/accountant permissions cannot inspect customer folio details -> 403
    const kitFolioTry = await folioDetailGet(
      makeJsonReq(`http://localhost/api/accountant/folios/${orderFolioId}`, 'GET', undefined, bizAKitchenCookie),
      { params: Promise.resolve({ id: orderFolioId }) }
    );
    expect(kitFolioTry.status).toBe(403);

    // Accountant can inspect their own tenant's folio -> 200
    const accFolioOk = await folioDetailGet(
      makeJsonReq(`http://localhost/api/accountant/folios/${orderFolioId}`, 'GET', undefined, bizAAccountantCookie),
      { params: Promise.resolve({ id: orderFolioId }) }
    );
    expect(accFolioOk.status).toBe(200);

    // Rival Business B CEO cannot view Business A's folio -> 404 (isolated)
    const crossFolioTry = await folioDetailGet(
      makeJsonReq(`http://localhost/api/accountant/folios/${orderFolioId}`, 'GET', undefined, bizBCeoCookie),
      { params: Promise.resolve({ id: orderFolioId }) }
    );
    expect(crossFolioTry.status).toBe(404);

    // Kitchen staff cannot update Bar department order -> 403 cross-department alert
    const crossDeptOrdTry = await deptOrderStatusPatch(
      makeJsonReq(
        `http://localhost/api/staff/orders/${barDeptOrderId}/status`,
        'PATCH',
        { status: 'accepted' },
        bizAKitchenCookie
      ),
      { params: Promise.resolve({ id: barDeptOrderId }) }
    );
    expect(crossDeptOrdTry.status).toBe(403);

    // Kitchen staff cannot manipulate Bar stock inventory -> 403
    const crossDeptInvTry = await staffInvPost(
      makeJsonReq(
        'http://localhost/api/staff/inventory',
        'POST',
        { productId: barProdId, movementType: 'wastage', quantity: 1, reason: 'Cross dept probe' },
        bizAKitchenCookie
      )
    );
    expect(crossDeptInvTry.status).toBe(403);
  });

  it('4. Public /api/health returns minimal availability only while /api/super-admin/health gates readiness diagnostics without leaking secrets', async () => {
    const env = process.env as Record<string, string | undefined>;
    const savedKeys = [
      'AUTH_SECRET',
      'PAYMENT_ENCRYPTION_KEY',
      'CRON_SECRET',
      'DATABASE_URL',
      'NEXT_PUBLIC_SUPABASE_URL',
      'SUPABASE_SERVICE_ROLE_KEY',
      'NEXT_PUBLIC_APP_URL',
      'RESEND_API_KEY',
      'GNV_PAYSTACK_PUBLIC_KEY',
      'GNV_PAYSTACK_SECRET_KEY',
    ];
    const backup: Record<string, string | undefined> = {};
    for (const k of savedKeys) backup[k] = env[k];
    const sweepSpy = vi.spyOn(shiftDomain, 'runAutoShiftClosingSweep');

    try {
      delete env.NEXT_PUBLIC_SUPABASE_URL;
      delete env.SUPABASE_SERVICE_ROLE_KEY;
      delete env.NEXT_PUBLIC_APP_URL;
      delete env.GNV_PAYSTACK_SECRET_KEY;

      const noGo = evaluateProductionReadiness();
      expect(noGo.verdict).toBe('NO_GO');
      expect(noGo.readyForProductionLaunch).toBe(false);
      expect(noGo.readyForRealCustomerPayments).toBe(false);
      expect(noGo.checks.governmentIdentityApiConnected).toBe(false);
      expect(noGo.checks.paymentOwnershipSeparationEnforced).toBe(true);
      expect(noGo.missingRequired.some((m) => m.includes('SUPABASE_SERVICE_ROLE_KEY'))).toBe(true);

      // Public /api/health must NEVER expose readiness flags, DB dialect, missing counts, or secrets
      const hRes = await healthGet(new NextRequest('http://localhost/api/health?sweep=1'));
      expect(hRes.status).toBe(200);
      const hJson = (await hRes.json()) as Record<string, unknown>;
      expect(Object.keys(hJson).sort()).toEqual(['ok', 'service', 'status', 'timestamp']);
      expect(hJson.ok).toBe(true);
      expect(hJson.status).toBe('healthy');
      expect(hJson.productionReadiness).toBeUndefined();
      expect(hJson.dialect).toBeUndefined();
      expect(hJson.autoClosedShifts).toBeUndefined();
      expect(sweepSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(hJson)).not.toContain(backup.AUTH_SECRET || 'nonexistent');

      // Detailed diagnostics are strictly restricted to authenticated Platform Super Admin
      const unauthAdminHealth = await superAdminHealthGet(makeJsonReq('http://localhost/api/super-admin/health', 'GET'));
      expect(unauthAdminHealth.status).toBe(401);

      const nonAdminHealth = await superAdminHealthGet(
        makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, bizACeoCookie)
      );
      expect(nonAdminHealth.status).toBe(403);

      const noGoAdminRes = await superAdminHealthGet(
        makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, superAdminCookie)
      );
      expect(noGoAdminRes.status).toBe(200);
      const noGoAdminJson = await noGoAdminRes.json();
      expect(noGoAdminJson.productionReadiness.verdict).toBe('NO_GO');
      expect(JSON.stringify(noGoAdminJson)).not.toContain(backup.AUTH_SECRET || 'nonexistent');

      // Populate full production keys (preserving active test AUTH_SECRET so existing signed session remains valid) -> admin diagnostics flip cleanly to GO, public /api/health stays minimal
      env.PAYMENT_ENCRYPTION_KEY = 'prod_enc_secret_64chars_abcdef0123456789abcdef';
      env.CRON_SECRET = 'prod_cron_secret_64chars_abcdef0123456789abcdef';
      env.DATABASE_URL = 'postgresql://hospitality_app:pw@db.supabase.co:5432/postgres';
      env.NEXT_PUBLIC_SUPABASE_URL = 'https://prodref.supabase.co';
      env.SUPABASE_SERVICE_ROLE_KEY = 'sb_service_role_prod_key_abcdef012345';
      env.NEXT_PUBLIC_APP_URL = 'https://app.hospitalityos.ng';
      env.RESEND_API_KEY = 're_prod_key_abcdef0123456789';
      env.GNV_PAYSTACK_PUBLIC_KEY = 'pk_test_placeholder';
      env.GNV_PAYSTACK_SECRET_KEY = 'sk_test_placeholder';

      const go = evaluateProductionReadiness();
      expect(go.verdict).toBe('GO');
      expect(go.readyForProductionLaunch).toBe(true);
      expect(go.readyForRealCustomerPayments).toBe(true);
      expect(go.checks.governmentIdentityApiConnected).toBe(false);

      const goHealth = await healthGet(new NextRequest('http://localhost/api/health'));
      const goHealthJson = (await goHealth.json()) as Record<string, unknown>;
      expect(Object.keys(goHealthJson).sort()).toEqual(['ok', 'service', 'status', 'timestamp']);
      expect(goHealthJson.productionReadiness).toBeUndefined();

      const goAdminRes = await superAdminHealthGet(
        makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, superAdminCookie)
      );
      expect(goAdminRes.status).toBe(200);
      const goAdminJson = await goAdminRes.json();
      expect(goAdminJson.productionReadiness.verdict).toBe('GO');
      expect(goAdminJson.productionReadiness.missingCount).toBe(0);

      // Rotating AUTH_SECRET invalidates previously signed session cookies on /api/super-admin/health
      env.AUTH_SECRET = 'prod_auth_secret_rotated_64chars_abcdef0123456789';
      const rotatedRes = await superAdminHealthGet(
        makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, superAdminCookie)
      );
      expect(rotatedRes.status).toBe(401);
    } finally {
      sweepSpy.mockRestore();
      for (const k of savedKeys) {
        if (backup[k] === undefined) delete env[k];
        else env[k] = backup[k];
      }
    }
  });
});
