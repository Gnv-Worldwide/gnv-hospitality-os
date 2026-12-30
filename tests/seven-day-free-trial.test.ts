import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-seven-day-trial-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { encryptSecret, hashPassword } from '@/lib/auth/crypto';
import { setOtpTestObserver } from '@/lib/auth/otp';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as verifyEmailRoute } from '@/app/api/auth/verify-email/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as managerSubGet, POST as managerSubPost } from '@/app/api/manager/subscription/route';
import { GET as managerOverviewGet } from '@/app/api/manager/overview/route';
import { GET as managerReportsGet } from '@/app/api/manager/reports/route';
import { POST as managerProductsPost } from '@/app/api/manager/products/route';
import { GET as managerCashiersGet } from '@/app/api/manager/cashiers/route';
import { POST as managerPoPost } from '@/app/api/manager/purchase-orders/route';
import { GET as managerSuppliersGet } from '@/app/api/manager/suppliers/route';
import { GET as managerDeliveryOvGet } from '@/app/api/manager/delivery/overview/route';
import { POST as managerDeliveryAssignPost } from '@/app/api/manager/delivery/assign/route';
import { POST as managerDeliveryZonesPost } from '@/app/api/manager/delivery/zones/route';
import { POST as managerDeliveryReconcilePost } from '@/app/api/manager/delivery/reconcile/route';
import { GET as accountantDashboardGet } from '@/app/api/accountant/dashboard/route';
import { GET as accountantFolioGet } from '@/app/api/accountant/folios/[id]/route';
import { GET as accountantStreamGet } from '@/app/api/accountant/stream/route';
import { POST as staffCashierPost } from '@/app/api/staff/cashier/route';
import { POST as staffOrdersPost } from '@/app/api/staff/orders/route';
import { GET as staffOrdersStreamGet } from '@/app/api/staff/orders/stream/route';
import { POST as staffApprovalsPost } from '@/app/api/staff/approvals/route';
import { POST as staffHrPost } from '@/app/api/staff/hr/route';
import { POST as staffInvCountPost } from '@/app/api/staff/inventory/count/route';
import { POST as staffMenuPost } from '@/app/api/staff/menu/route';
import { POST as staffShiftPost } from '@/app/api/staff/shift/route';
import { GET as staffGuestIdGet } from '@/app/api/staff/reception/guest-id/[registrationId]/route';
import { POST as publicQrOrderPost } from '@/app/api/public/qr/order/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerBankTransferPost } from '@/app/api/customer/payments/bank-transfer/route';
import { POST as customerPaymentVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as paymentWebhookPost } from '@/app/api/webhooks/payments/[provider]/route';
import { GET as riderWorkspaceGet } from '@/app/api/rider/workspace/route';
import { POST as riderRespondPost } from '@/app/api/rider/deliveries/[id]/respond/route';
import { POST as riderStatusPost } from '@/app/api/rider/deliveries/[id]/status/route';
import { GET as superAdminOverviewGet } from '@/app/api/super-admin/overview/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { sendSubscriptionReminderEmail } from '@/lib/email/centre';
import {
  activateEligibleSevenDayTrial,
  assertSubscriptionAccess,
  canonicalizeTrialEmail,
  getBusinessSubscriptionSummary,
  normalizeTrialPhone,
  TRIAL_DURATION_DAYS,
} from '@/lib/saas/subscriptions';
import { runSubscriptionLifecycleSweep } from '@/lib/saas/maintenance';
import { adminReviewSubscriptionTransfer } from '@/lib/saas/super-admin';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const match = raw.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : '';
}

describe('Phase 4: 7-Day Free Trial Architecture & Subscription Security', () => {
  const capturedOtps: Array<{ email: string; purpose: string; code: string }> = [];
  let superAdminCookie = '';

  let trialBizId = '';
  let trialSubId = '';
  let trialCeoCookie = '';
  let trialStaffCookie = '';
  let trialStartIso = '';
  let trialEndIso = '';

  let multiPropBiz2Id = '';
  let multiPropBiz3Id = '';
  let excessiveBiz4Id = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);
    setOtpTestObserver((ev) => capturedOtps.push(ev));

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;
  });

  afterAll(async () => {
    setOtpTestObserver(null);
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1. Default trial registration waits for OTP verification, blocks unverified access (402), and activates 7-day UTC Enterprise trial once verified', async () => {
    const ownerEmail = 'founder.alpha+test1@gmail.com';
    const regRes = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Zuma Crest Hotel',
        category: 'Hotels',
        address: '10 Victoria Island',
        city: 'Lagos',
        timezone: 'Africa/Lagos',
        ownerName: 'Chidi Okafor',
        ownerEmail,
        ownerPhone: '08035551100',
        ownerPassword: 'SecurePassword123',
        ownerDateOfBirth: '1988-05-14',
        startMode: 'trial',
        requireEmailVerification: true,
      })
    );
    expect(regRes.status).toBe(201);
    const regData = await regRes.json();
    expect(regData.requiresEmailVerification).toBe(true);
    expect(regData.subscription.isTrial).toBe(true);
    expect(regData.subscription.trialPendingVerification).toBe(true);
    expect(regData.subscription.status).toBe('pending_payment');

    trialBizId = regData.business.id;
    trialSubId = regData.subscription.subscriptionId;

    const db = await getDb();
    // Before OTP verification: trial_consumed_at is NULL, zero trial_claims rows, operations locked with 402
    const preBiz = (await db.prepare(`SELECT trial_consumed_at FROM businesses WHERE id = ?`).get(trialBizId)) as {
      trial_consumed_at: string | null;
    };
    expect(preBiz.trial_consumed_at).toBeNull();
    const preClaim = await db.prepare(`SELECT id FROM trial_claims WHERE business_id = ?`).get(trialBizId);
    expect(preClaim).toBeUndefined();

    await expect(assertSubscriptionAccess(db, trialBizId, { feature: 'restaurant_pos' })).rejects.toMatchObject({
      status: 402,
      code: 'SUBSCRIPTION_RESTRICTED',
    });

    // Unverified login blocked
    const preLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: ownerEmail,
        password: 'SecurePassword123',
      })
    );
    expect(preLogin.status).toBe(403);

    // Verify with 6-digit OTP concurrently -> ONLY ONE succeeds, activates 7-day UTC Enterprise trial cleanly
    const otp = [...capturedOtps].reverse().find((o) => o.email === ownerEmail && o.purpose === 'verify_email');
    expect(otp?.code).toMatch(/^\d{6}$/);

    const [verifyResA, verifyResB] = await Promise.all([
      verifyEmailRoute(makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { email: ownerEmail, code: otp!.code })),
      verifyEmailRoute(makeJsonReq('http://localhost/api/auth/verify-email', 'POST', { email: ownerEmail, code: otp!.code })),
    ]);
    const statuses = [verifyResA.status, verifyResB.status].sort();
    expect(statuses).toEqual([200, 400]);
    const verifyRes = verifyResA.status === 200 ? verifyResA : verifyResB;
    const verifyData = await verifyRes.json();
    expect(verifyData.trialActivated).toBe(true);
    expect(verifyData.redirectTo).toBe('/manager');
    trialCeoCookie = extractSessionCookie(verifyRes);
    expect(trialCeoCookie.length).toBeGreaterThan(10);

    // Verify Enterprise entitlements, exact 7-day UTC span, and 0-day unpaid grace policy
    const summaryRes = await managerSubGet(makeJsonReq('http://localhost/api/manager/subscription', 'GET', undefined, trialCeoCookie));
    expect(summaryRes.status).toBe(200);
    const summary = await summaryRes.json();
    expect(summary.subscription.isTrial).toBe(true);
    expect(summary.subscription.status).toBe('active');
    expect(summary.subscription.planCode).toBe('enterprise');
    expect(summary.subscription.maxStaff).toBe(30);
    expect(summary.subscription.maxBranches).toBe(5);
    expect(summary.subscription.gracePeriodDays).toBe(0);
    expect(summary.subscription.trialDurationDays).toBe(TRIAL_DURATION_DAYS);
    expect(summary.subscription.businessTimezone).toBe('Africa/Lagos');
    expect(summary.subscription.features).toContain('basic_hotel');
    expect(summary.subscription.features).toContain('inventory_management');
    expect(summary.subscription.features).toContain('advanced_reports');
    expect(summary.subscription.features).toContain('offline_mode');

    trialStartIso = summary.subscription.trialStartedAt;
    trialEndIso = summary.subscription.trialEndsAt;
    const durationMs = new Date(trialEndIso).getTime() - new Date(trialStartIso).getTime();
    expect(durationMs).toBe(7 * 86_400_000);
  });

  it('2. Prevents duplicate/concurrent trial resets, rejects staff activation/extension (403), flags multi-property duplicates without blocking, and caps excessive alias abuse', async () => {
    const db = await getDb();

    // Concurrent re-activation cannot reset or extend trial_ends_at
    const [re1, re2] = await Promise.all([
      activateEligibleSevenDayTrial(db, { businessId: trialBizId }),
      activateEligibleSevenDayTrial(db, { businessId: trialBizId }),
    ]);
    expect(re1.activated).toBe(false);
    expect(re1.alreadyConsumed).toBe(true);
    expect(re2.activated).toBe(false);
    expect(re2.alreadyConsumed).toBe(true);

    const afterBiz = (await db.prepare(`SELECT trial_ends_at FROM businesses WHERE id = ?`).get(trialBizId)) as {
      trial_ends_at: string;
    };
    expect(afterBiz.trial_ends_at).toBe(trialEndIso);

    // Staff account cannot manage subscriptions (403) nor extend trials (403)
    const brRow = (await db.prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`).get(trialBizId)) as {
      id: string;
    };
    const staffId = newId('usr');
    const empId = newId('emp');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, full_name, password_hash, portal_type, email_verified, is_active)
         VALUES (?, 'cashier@zumacrest.test', '08090001111', 'Waiter Staff', ?, 'staff', 1, 1)`
      )
      .run(staffId, hashPassword('StaffPass123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, business_id, branch_id, user_id, employee_code, role, permissions_json, status)
         VALUES (?, ?, ?, ?, 'EMP-STAFF1', 'cashier', '["pos.create_order"]', 'active')`
      )
      .run(empId, trialBizId, brRow.id, staffId);
    const staffSess = await createUserSession({
      userId: staffId,
      businessId: trialBizId,
      branchId: null,
      deviceInfo: 'vitest-staff',
      ipAddress: '127.0.0.1',
    });
    trialStaffCookie = staffSess.signedCookie;

    const staffSubAttempt = await managerSubPost(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', { action: 'create_invoice', planCode: 'essential' }, staffSess.signedCookie)
    );
    expect(staffSubAttempt.status).toBe(403);

    const ceoSuperAdminAttempt = await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${trialBizId}`, 'PATCH', { action: 'extend_trial', extendDays: 7, reason: 'Self extend' }, trialCeoCookie),
      { params: Promise.resolve({ id: trialBizId }) }
    );
    expect(ceoSuperAdminAttempt.status).toBe(403);

    // Ordinary business manager (without BUSINESS_SETTINGS_MANAGE) cannot manage subscription/trial
    const mgrId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, full_name, password_hash, portal_type, email_verified, is_active)
         VALUES (?, 'gm@zumacrest.test', '08090002222', 'Ordinary Manager', ?, 'staff', 1, 1)`
      )
      .run(mgrId, hashPassword('MgrPass123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, business_id, branch_id, user_id, employee_code, role, permissions_json, status)
         VALUES (?, ?, ?, ?, 'EMP-MGR1', 'manager', '["pos.orders.view","reports.executive"]', 'active')`
      )
      .run(newId('emp'), trialBizId, brRow.id, mgrId);
    const mgrSess = await createUserSession({
      userId: mgrId,
      businessId: trialBizId,
      branchId: brRow.id,
      deviceInfo: 'vitest-manager',
      ipAddress: '127.0.0.1',
    });
    const mgrSubAttempt = await managerSubPost(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', { action: 'create_invoice', planCode: 'essential' }, mgrSess.signedCookie)
    );
    expect(mgrSubAttempt.status).toBe(403);

    // Same business identity re-registration with fresh email & phone is blocked immediately (cannot reset via disposable email)
    const sameBizClone = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Zuma Crest Hotel',
        category: 'Hotels',
        address: '10 Victoria Island',
        city: 'Lagos',
        ownerName: 'Another Person',
        ownerEmail: 'brandnew.disposable@proton.test',
        ownerPhone: '08120009988',
        ownerPassword: 'SecurePassword123',
        ownerDateOfBirth: '1988-05-14',
        startMode: 'trial',
      })
    );
    expect(sameBizClone.status).toBe(201);
    const sameBizData = await sameBizClone.json();
    expect(sameBizData.subscription.status).toBe('pending_payment');
    expect(sameBizData.subscription.requiresPayment).toBe(true);

    // Multi-property legitimate owner (2nd distinct property using Gmail dot/plus + 2340.. phone normalization): allowed + flagged_duplicate
    expect(canonicalizeTrialEmail('F.ounder.Alpha+hotel2@googlemail.com')).toBe('founderalpha@gmail.com');
    expect(normalizeTrialPhone('+23408035551100')).toBe('08035551100');
    const reg2 = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Zuma Crest Lounge',
        category: 'Lounges',
        address: '15 Admiralty Way',
        city: 'Lagos',
        ownerName: 'Chidi Okafor',
        ownerEmail: 'founder.alpha+lounge@gmail.com',
        ownerPhone: '+23408035551100',
        ownerPassword: 'SecurePassword123',
        ownerDateOfBirth: '1988-05-14',
        startMode: 'trial',
      })
    );
    expect(reg2.status).toBe(201);
    const reg2Data = await reg2.json();
    expect(reg2Data.subscription.status).toBe('active');
    multiPropBiz2Id = reg2Data.business.id;

    const biz2Row = (await db.prepare(`SELECT trial_review_status FROM businesses WHERE id = ?`).get(multiPropBiz2Id)) as {
      trial_review_status: string;
    };
    expect(biz2Row.trial_review_status).toBe('flagged_duplicate');

    // 3rd matching claim (>= 2 prior claims) is capped into pending_payment pending Super Admin review
    const reg3 = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Zuma Crest Bistro',
        category: 'Restaurants',
        address: '21 Ikoyi Road',
        city: 'Lagos',
        ownerName: 'Chidi Okafor',
        ownerEmail: 'f.o.u.n.d.e.r.alpha@gmail.com',
        ownerPhone: '08035551100',
        ownerPassword: 'SecurePassword123',
        ownerDateOfBirth: '1988-05-14',
        startMode: 'trial',
      })
    );
    expect(reg3.status).toBe(201);
    const reg3Data = await reg3.json();
    expect(reg3Data.subscription.status).toBe('pending_payment');
    expect(reg3Data.subscription.requiresPayment).toBe(true);
    multiPropBiz3Id = reg3Data.business.id;
    excessiveBiz4Id = sameBizData.business.id;
  });

  it('3. Sends idempotent 3d, 1d, and expired reminder emails without premature Day-0 warning, enforces 0-day grace expiry, and preserves business data', async () => {
    const db = await getDb();
    const startDate = new Date(trialStartIso);

    // Seed real operational records to confirm zero deletion on expiry
    const custId = newId('cus');
    const prodId = newId('prd');
    const brDept = (await db
      .prepare(`SELECT br.id AS branch_id, d.id AS dept_id FROM branches br JOIN departments d ON d.branch_id = br.id WHERE br.business_id = ? LIMIT 1`)
      .get(trialBizId)) as { branch_id: string; dept_id: string };
    await db
      .prepare(`INSERT INTO customers (id, business_id, full_name, phone) VALUES (?, ?, 'Ada Customer', '08011112222')`)
      .run(custId, trialBizId);
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, selling_price, purchase_price, current_qty)
         VALUES (?, ?, ?, ?, 'Jollof Rice', 'SKU-JLF-1', 'prepared_food', 5500, 2000, 25)`
      )
      .run(prodId, trialBizId, brDept.branch_id, brDept.dept_id);

    // Prepare customer, unpaid order (created while active), payment configs, guest registration, and riders BEFORE expiry
    const custUserId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, full_name, password_hash, portal_type, email_verified, is_active)
         VALUES (?, 'guest.bill@test.com', '08077778888', 'Ada Customer', ?, 'customer', 1, 1)`
      )
      .run(custUserId, hashPassword('GuestPass123!'));
    await db
      .prepare(`UPDATE customers SET user_id = ? WHERE id = ?`)
      .run(custUserId, custId);
    const custSess = await createUserSession({
      userId: custUserId,
      businessId: null,
      branchId: null,
      deviceInfo: 'vitest-customer',
      ipAddress: '127.0.0.1',
    });

    await db
      .prepare(
        `INSERT INTO business_bank_accounts (id, business_id, branch_id, bank_name, account_name, account_number, purpose, is_default, verification_status, is_active)
         VALUES (?, ?, ?, 'GTBank', 'Zuma Crest Hotel', '0123456789', 'main', 1, 'verified', 1)`
      )
      .run(newId('bba'), trialBizId, brDept.branch_id);

    const businessWebhookSecret = 'paystack_tenant_whsec_test_only_12345';
    await db
      .prepare(
        `INSERT INTO payment_provider_configs (id, business_id, provider, is_enabled, mode, public_key, secret_key_encrypted, webhook_secret_encrypted)
         VALUES (?, ?, 'paystack', 1, 'test', 'pk_test_biz_only', ?, ?)`
      )
      .run(newId('ppc'), trialBizId, encryptSecret('sk_test_biz_only'), encryptSecret(businessWebhookSecret));

    // Create unpaid customer orders during active trial (for bank-transfer/verify, webhook, and delivery tests)
    const makeCustomerOrder = async () => {
      const r = await customerOrdersPost(
        makeJsonReq(
          'http://localhost/api/customer/orders',
          'POST',
          {
            businessId: trialBizId,
            branchId: brDept.branch_id,
            orderType: 'takeaway',
            paymentChoice: 'online_paystack',
            items: [{ productId: prodId, quantity: 1 }],
          },
          custSess.signedCookie
        )
      );
      expect(r.status).toBe(201);
      return (await r.json()) as { orderId: string; folioId: string };
    };
    const activeOrd1 = await makeCustomerOrder();
    const activeOrd2 = await makeCustomerOrder();
    const activeOrd3 = await makeCustomerOrder();

    // Cross-tenant attempt while both Business #1 and Business #2 have ACTIVE trials -> isolated cleanly (404 Folio not found)
    const biz2CeoUserRow = (await db
      .prepare(`SELECT u.id FROM users u JOIN employees e ON e.user_id = u.id WHERE e.business_id = ? LIMIT 1`)
      .get(multiPropBiz2Id)) as { id: string };
    const biz2CeoSess = await createUserSession({
      userId: biz2CeoUserRow.id,
      businessId: multiPropBiz2Id,
      branchId: null,
      deviceInfo: 'vitest-cross-tenant',
      ipAddress: '127.0.0.1',
    });
    const crossTenantFolioRes = await accountantFolioGet(
      makeJsonReq(`http://localhost/api/accountant/folios/${activeOrd1.folioId}`, 'GET', undefined, biz2CeoSess.signedCookie),
      { params: Promise.resolve({ id: activeOrd1.folioId }) }
    );
    expect(crossTenantFolioRes.status).toBe(404);

    // Verify active trial operational access BEFORE expiry (zones, cashiers, streams, rider workspace)
    const ownRiderUserId = newId('usr');
    const ownRiderId = newId('rdr');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, full_name, password_hash, portal_type, email_verified, is_active)
         VALUES (?, 'ownrider@zumacrest.test', '08055551111', 'Own Rider', ?, 'staff', 1, 1)`
      )
      .run(ownRiderUserId, hashPassword('RiderPass123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, business_id, branch_id, user_id, employee_code, role, permissions_json, status)
         VALUES (?, ?, ?, ?, 'EMP-RDR1', 'rider', '["rider.operations"]', 'active')`
      )
      .run(newId('emp'), trialBizId, brDept.branch_id, ownRiderUserId);
    await db
      .prepare(
        `INSERT INTO riders (id, rider_ref, user_id, business_id, branch_id, rider_type, full_name, phone, is_approved, account_status, availability_status)
         VALUES (?, 'RDR-OWN-01', ?, ?, ?, 'business_owned', 'Own Rider', '08055551111', 1, 'active', 'available')`
      )
      .run(ownRiderId, ownRiderUserId, trialBizId, brDept.branch_id);
    const ownRiderSess = await createUserSession({
      userId: ownRiderUserId,
      businessId: trialBizId,
      branchId: brDept.branch_id,
      deviceInfo: 'vitest-own-rider',
      ipAddress: '127.0.0.1',
    });

    const extRiderUserId = newId('usr');
    const extRiderId = newId('rdr');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, full_name, password_hash, portal_type, email_verified, is_active)
         VALUES (?, 'ext.pool@gnvrider.test', '08066662222', 'Pool Rider', ?, 'staff', 1, 1)`
      )
      .run(extRiderUserId, hashPassword('RiderPass123!'));
    await db
      .prepare(
        `INSERT INTO riders (id, rider_ref, user_id, business_id, branch_id, rider_type, full_name, phone, is_approved, account_status, availability_status)
         VALUES (?, 'RDR-EXT-01', ?, NULL, NULL, 'external_pool', 'Pool Rider', '08066662222', 1, 'active', 'available')`
      )
      .run(extRiderId, extRiderUserId);
    const extRiderSess = await createUserSession({
      userId: extRiderUserId,
      businessId: null,
      branchId: null,
      deviceInfo: 'vitest-ext-rider',
      ipAddress: '127.0.0.1',
    });

    const ownDelivId = newId('dlv');
    const extPendingDelivId = newId('dlv');
    const extInFlightDelivId = newId('dlv');
    await db
      .prepare(
        `INSERT INTO deliveries (id, delivery_ref, business_id, branch_id, order_id, rider_id, assignment_mode, status, delivery_address, delivery_fee)
         VALUES (?, 'DLV-OWN-1', ?, ?, ?, ?, 'auto_inhouse', 'accepted_by_rider', '10 VI', 1500),
                (?, 'DLV-EXT-NEW', ?, ?, ?, ?, 'external_pool', 'rider_assigned', '12 VI', 1500),
                (?, 'DLV-EXT-RUN', ?, ?, ?, ?, 'external_pool', 'picked_up', '14 VI', 1500)`
      )
      .run(
        ownDelivId, trialBizId, brDept.branch_id, activeOrd1.orderId, ownRiderId,
        extPendingDelivId, trialBizId, brDept.branch_id, activeOrd2.orderId, extRiderId,
        extInFlightDelivId, trialBizId, brDept.branch_id, activeOrd3.orderId, extRiderId
      );

    const guestRegId = newId('greg');
    await db
      .prepare(
        `INSERT INTO guest_registrations (id, business_id, customer_id, full_name, phone, phone_normalized)
         VALUES (?, ?, ?, 'Ada Customer', '08077778888', '08077778888')`
      )
      .run(guestRegId, trialBizId, custId);

    const activeMgrUserId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, full_name, password_hash, portal_type, email_verified, is_active)
         VALUES (?, 'ops.mgr@zumacrest.test', '08077779999', 'Ops Manager', ?, 'staff', 1, 1)`
      )
      .run(activeMgrUserId, hashPassword('ManagerPass123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, business_id, branch_id, user_id, employee_code, role, permissions_json, status)
         VALUES (?, ?, ?, ?, 'EMP-MGR99', 'manager', '["delivery.manage","departments.manage"]', 'active')`
      )
      .run(newId('emp'), trialBizId, brDept.branch_id, activeMgrUserId);
    const activeMgrSess = await createUserSession({
      userId: activeMgrUserId,
      businessId: trialBizId,
      branchId: brDept.branch_id,
      deviceInfo: 'vitest-active-mgr',
      ipAddress: '127.0.0.1',
    });

    const [activeCashiers, activeStream, activeAccStream, activeZones, activeOwnRdrWs] = await Promise.all([
      managerCashiersGet(makeJsonReq('http://localhost/api/manager/cashiers', 'GET', undefined, trialCeoCookie)),
      staffOrdersStreamGet(makeJsonReq(`http://localhost/api/staff/orders/stream?departmentId=${brDept.dept_id}`, 'GET', undefined, trialCeoCookie)),
      accountantStreamGet(makeJsonReq('http://localhost/api/accountant/stream', 'GET', undefined, trialCeoCookie)),
      managerDeliveryZonesPost(
        makeJsonReq('http://localhost/api/manager/delivery/zones', 'POST', { branchId: brDept.branch_id, name: 'VI Zone', deliveryFee: 1500 }, activeMgrSess.signedCookie)
      ),
      riderWorkspaceGet(makeJsonReq('http://localhost/api/rider/workspace', 'GET', undefined, ownRiderSess.signedCookie)),
    ]);
    expect(activeCashiers.status).toBe(200);
    expect(activeStream.status).toBe(200);
    await activeStream.body?.cancel();
    expect(activeAccStream.status).toBe(200);
    await activeAccStream.body?.cancel();
    expect(activeZones.status).toBe(201);
    expect(activeOwnRdrWs.status).toBe(200);

    // Day 0 (+1h): active, no premature expiring_soon
    const day0Sweep = await runSubscriptionLifecycleSweep(db, new Date(startDate.getTime() + 3_600_000));
    const subDay0 = (await db.prepare(`SELECT status, last_reminder_stage FROM subscriptions WHERE id = ?`).get(trialSubId)) as {
      status: string;
      last_reminder_stage: string;
    };
    expect(subDay0.status).toBe('active');
    expect(subDay0.last_reminder_stage).toBe('');
    expect(day0Sweep.trialReminders3d).toBe(0);

    // Day 4.5 (2.5 days left -> <= 3d): fires trial_3d once, idempotently
    const day4_5 = new Date(new Date(trialEndIso).getTime() - 60 * 3_600_000);
    await runSubscriptionLifecycleSweep(db, day4_5);
    await runSubscriptionLifecycleSweep(db, day4_5); // duplicate run
    const logs3d = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM subscription_notifications WHERE business_id = ? AND milestone = 'trial_3d' AND channel = 'in_app'`)
      .get(trialBizId)) as { cnt: number };
    expect(logs3d.cnt).toBe(1);

    // Day 6.5 (12 hours left -> <= 1d): fires trial_1d once, idempotently
    const day6_5 = new Date(new Date(trialEndIso).getTime() - 12 * 3_600_000);
    await runSubscriptionLifecycleSweep(db, day6_5);
    await runSubscriptionLifecycleSweep(db, day6_5);
    const logs1d = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM subscription_notifications WHERE business_id = ? AND milestone = 'trial_1d' AND channel = 'in_app'`)
      .get(trialBizId)) as { cnt: number };
    expect(logs1d.cnt).toBe(1);

    // Overlapping concurrent cron reminder send must gracefully deduplicate without throwing
    const [concurrentMailA, concurrentMailB] = await Promise.all([
      sendSubscriptionReminderEmail(db, {
        businessId: trialBizId,
        businessName: 'Zuma Crest Hotel',
        subscriptionId: trialSubId,
        planName: 'Enterprise (7-Day Free Trial)',
        expiryDateIso: trialEndIso,
        daysRemaining: 2,
        intervalKey: 'trial_3d',
        subject: '3d',
        heading: '3d',
        bodyHtml: '<p>3d</p>',
      }),
      sendSubscriptionReminderEmail(db, {
        businessId: trialBizId,
        businessName: 'Zuma Crest Hotel',
        subscriptionId: trialSubId,
        planName: 'Enterprise (7-Day Free Trial)',
        expiryDateIso: trialEndIso,
        daysRemaining: 2,
        intervalKey: 'trial_3d',
        subject: '3d',
        heading: '3d',
        bodyHtml: '<p>3d</p>',
      }),
    ]);
    expect(concurrentMailA.skippedDuplicate && concurrentMailB.skippedDuplicate).toBe(true);

    // Changing business timezone cannot shift UTC expiry
    await db.prepare(`UPDATE businesses SET timezone = 'Pacific/Honolulu' WHERE id = ?`).run(trialBizId);

    // Immediately after 7-day expiry (+5s): strict 0-day unpaid grace -> immediate expired + preserved data!
    const afterExpiry = new Date(new Date(trialEndIso).getTime() + 5000);
    await runSubscriptionLifecycleSweep(db, afterExpiry);
    await runSubscriptionLifecycleSweep(db, afterExpiry);

    const subExpired = (await db.prepare(`SELECT status, grace_period_days FROM subscriptions WHERE id = ?`).get(trialSubId)) as {
      status: string;
      grace_period_days: number;
    };
    expect(subExpired.status).toBe('expired');
    expect(subExpired.grace_period_days).toBe(0);

    const logsExp = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM subscription_notifications WHERE business_id = ? AND milestone = 'trial_expired' AND channel = 'in_app'`)
      .get(trialBizId)) as { cnt: number };
    expect(logsExp.cnt).toBe(1);

    await expect(assertSubscriptionAccess(db, trialBizId, { feature: 'restaurant_pos' })).rejects.toMatchObject({
      status: 402,
      code: 'SUBSCRIPTION_RESTRICTED',
    });

    // Server-side API enforcement across operational routes once expired (frontend cannot bypass)
    const tableToken = 'qr-expired-test-token';
    await db
      .prepare(`INSERT INTO tables (id, business_id, branch_id, table_number, qr_token) VALUES (?, ?, ?, 'T1', ?)`)
      .run(newId('tbl'), trialBizId, brDept.branch_id, tableToken);

    const [
      repRes, prodRes, accRes, cashRes, ordRes, qrRes, ovKeepRes, subKeepRes,
      mgrCashiersExp, mgrPoExp, mgrSupExp, mgrDelivOvExp, mgrDelivAssignExp, mgrDelivZonesExp, mgrDelivRecExp,
      staffApprExp, staffHrExp, staffCntExp, staffMenuExp, staffShiftExp, staffStreamExp,
      accFolioExp, accStreamExp, guestIdExp, newCustOrdExp,
      ownRdrWsExp, ownRdrStatExp, extAcceptExp, extInFlightRes,
      crossTenantPayRes,
    ] = await Promise.all([
      managerReportsGet(makeJsonReq('http://localhost/api/manager/reports', 'GET', undefined, trialCeoCookie)),
      managerProductsPost(
        makeJsonReq('http://localhost/api/manager/products', 'POST', { name: 'Blocked Dish', departmentId: brDept.dept_id }, trialCeoCookie)
      ),
      accountantDashboardGet(makeJsonReq('http://localhost/api/accountant/dashboard', 'GET', undefined, trialCeoCookie)),
      staffCashierPost(
        makeJsonReq('http://localhost/api/staff/cashier', 'POST', { action: 'open', departmentId: brDept.dept_id, openingBalance: 0 }, trialCeoCookie)
      ),
      staffOrdersPost(
        makeJsonReq('http://localhost/api/staff/orders', 'POST', { departmentId: brDept.dept_id, items: [{ productId: prodId, quantity: 1 }] }, trialCeoCookie)
      ),
      publicQrOrderPost(
        makeJsonReq('http://localhost/api/public/qr/order', 'POST', { qrToken: tableToken, items: [{ productId: prodId, quantity: 1 }] })
      ),
      managerOverviewGet(makeJsonReq('http://localhost/api/manager/overview', 'GET', undefined, trialCeoCookie)),
      managerSubGet(makeJsonReq('http://localhost/api/manager/subscription', 'GET', undefined, trialCeoCookie)),
      managerCashiersGet(makeJsonReq('http://localhost/api/manager/cashiers', 'GET', undefined, trialCeoCookie)),
      managerPoPost(makeJsonReq('http://localhost/api/manager/purchase-orders', 'POST', { departmentId: brDept.dept_id, items: [] }, trialCeoCookie)),
      managerSuppliersGet(makeJsonReq('http://localhost/api/manager/suppliers', 'GET', undefined, trialCeoCookie)),
      managerDeliveryOvGet(makeJsonReq('http://localhost/api/manager/delivery/overview', 'GET', undefined, trialCeoCookie)),
      managerDeliveryAssignPost(makeJsonReq('http://localhost/api/manager/delivery/assign', 'POST', { deliveryId: ownDelivId }, trialCeoCookie)),
      managerDeliveryZonesPost(makeJsonReq('http://localhost/api/manager/delivery/zones', 'POST', { branchId: brDept.branch_id, name: 'Blocked', deliveryFee: 1000 }, trialCeoCookie)),
      managerDeliveryReconcilePost(makeJsonReq('http://localhost/api/manager/delivery/reconcile', 'POST', { deliveryId: ownDelivId, amountRemitted: 0 }, trialCeoCookie)),
      staffApprovalsPost(makeJsonReq('http://localhost/api/staff/approvals', 'POST', { requestType: 'refund', reason: 'test' }, trialStaffCookie)),
      staffHrPost(makeJsonReq('http://localhost/api/staff/hr', 'POST', { action: 'clock_in' }, trialStaffCookie)),
      staffInvCountPost(makeJsonReq('http://localhost/api/staff/inventory/count', 'POST', { productId: prodId, countedQty: 25 }, trialCeoCookie)),
      staffMenuPost(makeJsonReq('http://localhost/api/staff/menu', 'POST', { productId: prodId, available: false }, trialCeoCookie)),
      staffShiftPost(makeJsonReq('http://localhost/api/staff/shift', 'POST', { shiftId: 'shf_missing' }, trialCeoCookie)),
      staffOrdersStreamGet(makeJsonReq('http://localhost/api/staff/orders/stream', 'GET', undefined, trialCeoCookie)),
      accountantFolioGet(makeJsonReq(`http://localhost/api/accountant/folios/${activeOrd1.folioId}`, 'GET', undefined, trialCeoCookie), { params: Promise.resolve({ id: activeOrd1.folioId }) }),
      accountantStreamGet(makeJsonReq('http://localhost/api/accountant/stream', 'GET', undefined, trialCeoCookie)),
      staffGuestIdGet(makeJsonReq(`http://localhost/api/staff/reception/guest-id/${guestRegId}`, 'GET', undefined, trialCeoCookie), { params: Promise.resolve({ registrationId: guestRegId }) }),
      customerOrdersPost(makeJsonReq('http://localhost/api/customer/orders', 'POST', { businessId: trialBizId, branchId: brDept.branch_id, orderType: 'takeaway', items: [{ productId: prodId, quantity: 1 }] }, custSess.signedCookie)),
      riderWorkspaceGet(makeJsonReq('http://localhost/api/rider/workspace', 'GET', undefined, ownRiderSess.signedCookie)),
      riderStatusPost(makeJsonReq(`http://localhost/api/rider/deliveries/${ownDelivId}/status`, 'POST', { status: 'picked_up' }, ownRiderSess.signedCookie), { params: Promise.resolve({ id: ownDelivId }) }),
      riderRespondPost(makeJsonReq(`http://localhost/api/rider/deliveries/${extPendingDelivId}/respond`, 'POST', { decision: 'accept' }, extRiderSess.signedCookie), { params: Promise.resolve({ id: extPendingDelivId }) }),
      riderStatusPost(makeJsonReq(`http://localhost/api/rider/deliveries/${extInFlightDelivId}/status`, 'POST', { status: 'delivered' }, extRiderSess.signedCookie), { params: Promise.resolve({ id: extInFlightDelivId }) }),
      riderRespondPost(makeJsonReq(`http://localhost/api/rider/deliveries/${extPendingDelivId}/respond`, 'POST', { decision: 'accept' }, ownRiderSess.signedCookie), { params: Promise.resolve({ id: extPendingDelivId }) }),
    ]);

    expect(repRes.status).toBe(402);
    expect(prodRes.status).toBe(402);
    expect(accRes.status).toBe(402);
    expect(cashRes.status).toBe(402);
    expect(ordRes.status).toBe(402);
    expect(qrRes.status).toBe(402);
    expect(mgrCashiersExp.status).toBe(402);
    expect(mgrPoExp.status).toBe(402);
    expect(mgrSupExp.status).toBe(402);
    expect(mgrDelivOvExp.status).toBe(402);
    expect(mgrDelivAssignExp.status).toBe(402);
    expect(mgrDelivZonesExp.status).toBe(402);
    expect(mgrDelivRecExp.status).toBe(402);
    expect(staffApprExp.status).toBe(402);
    expect(staffHrExp.status).toBe(402);
    expect(staffCntExp.status).toBe(402);
    expect(staffMenuExp.status).toBe(402);
    expect(staffShiftExp.status).toBe(402);
    expect(staffStreamExp.status).toBe(402);
    expect(accFolioExp.status).toBe(402);
    expect(accStreamExp.status).toBe(402);
    expect(guestIdExp.status).toBe(402);
    expect(newCustOrdExp.status).toBe(402);
    expect(ownRdrWsExp.status).toBe(402);
    expect(ownRdrStatExp.status).toBe(402);
    expect(extAcceptExp.status).toBe(402); // Cannot accept new delivery for expired tenant
    expect(extInFlightRes.status).toBe(200); // Already picked-up external delivery can still be completed safely
    expect(crossTenantPayRes.status).toBe(402);
    expect(ovKeepRes.status).toBe(200); // Owner retains read-only access to view preserved data & upgrade CTA
    expect(subKeepRes.status).toBe(200);

    // Existing customer outstanding-bill payment MUST continue working even while trial is expired
    const billTransferRes = await customerBankTransferPost(
      makeJsonReq(
        'http://localhost/api/customer/payments/bank-transfer',
        'POST',
        { orderId: activeOrd1.orderId, transferReference: 'GTB-BILL-SETTLE-01', senderName: 'Ada Customer' },
        custSess.signedCookie
      )
    );
    expect(billTransferRes.status).toBe(201);

    const ord1Row = (await db.prepare(`SELECT gateway_ref, total_amount FROM orders WHERE id = ?`).get(activeOrd1.orderId)) as {
      gateway_ref: string;
      total_amount: number;
    };
    const billVerifyRes = await customerPaymentVerifyPost(
      makeJsonReq(
        'http://localhost/api/customer/payments/verify',
        'POST',
        { orderId: activeOrd1.orderId, provider: 'paystack', gatewayRef: ord1Row.gateway_ref, confirmSandbox: true },
        custSess.signedCookie
      )
    );
    expect(billVerifyRes.status).toBe(200);

    // Genuine Paystack payment-provider webhook settling existing order #2 while trial is expired MUST succeed (200)
    const ord2Row = (await db.prepare(`SELECT gateway_ref, total_amount FROM orders WHERE id = ?`).get(activeOrd2.orderId)) as {
      gateway_ref: string;
      total_amount: number;
    };
    const whBody = JSON.stringify({
      event: 'charge.success',
      data: {
        reference: ord2Row.gateway_ref,
        amount: Math.round(Number(ord2Row.total_amount) * 100),
        status: 'success',
        metadata: { businessId: trialBizId, orderId: activeOrd2.orderId, scope: 'business_customer' },
      },
    });
    const whSig = crypto.createHmac('sha512', businessWebhookSecret).update(whBody).digest('hex');
    const whReq = new NextRequest('http://localhost/api/webhooks/payments/paystack', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-paystack-signature': whSig },
      body: whBody,
    });
    const whRes = await paymentWebhookPost(whReq, { params: Promise.resolve({ provider: 'paystack' }) });
    expect(whRes.status).toBe(200);

    // Preserved customer and inventory records after expiry
    const keptCust = await db.prepare(`SELECT id FROM customers WHERE id = ? AND business_id = ?`).get(custId, trialBizId);
    const keptProd = (await db.prepare(`SELECT current_qty FROM products WHERE id = ? AND business_id = ?`).get(prodId, trialBizId)) as {
      current_qty: number;
    };
    expect(keptCust).toBeDefined();
    expect(keptProd.current_qty).toBe(22); // 25 opening stock minus 3 orders placed during trial
  });

  it('4. Upgrades expired trial to paid annual subscription cleanly, records conversion, supports direct pay_now mode, and verifies Super Admin analytics/governance', async () => {
    const db = await getDb();

    // Expired trial CEO creates Professional upgrade invoice & pays via bank transfer -> Super Admin approves
    const invRes = await managerSubPost(
      makeJsonReq('http://localhost/api/manager/subscription', 'POST', { action: 'create_invoice', planCode: 'professional', billingAction: 'upgrade' }, trialCeoCookie)
    );
    expect(invRes.status).toBe(201);
    const invData = await invRes.json();

    const bankRes = await managerSubPost(
      makeJsonReq(
        'http://localhost/api/manager/subscription',
        'POST',
        { action: 'submit_bank_transfer', invoiceId: invData.invoice.id, senderName: 'Chidi Okafor', senderBank: 'UBA' },
        trialCeoCookie
      )
    );
    expect(bankRes.status).toBe(201);
    const bankData = await bankRes.json();

    const saRow = (await db.prepare(`SELECT id, full_name FROM users WHERE portal_type = 'platform_admin' LIMIT 1`).get()) as {
      id: string;
      full_name: string;
    };
    const approveRes = await adminReviewSubscriptionTransfer(db, {
      paymentId: bankData.transfer.paymentId,
      decision: 'approve',
      notes: 'Matched on UBA statement',
      actorUserId: saRow.id,
      actorName: saRow.full_name,
    });
    expect(approveRes.status).toBe('paid');

    const postUpgrade = await getBusinessSubscriptionSummary(db, trialBizId);
    expect(postUpgrade.subscription.status).toBe('active');
    expect(postUpgrade.subscription.isTrial).toBe(false);
    expect(postUpgrade.subscription.planCode).toBe('professional');
    expect(postUpgrade.subscription.trialConvertedAt).toBeTruthy();

    // Audit log captured trial conversion, and trial cannot be re-activated over paid plan
    const convAudit = await db
      .prepare(`SELECT action FROM audit_logs WHERE business_id = ? AND action = 'trial_converted_to_paid'`)
      .get(trialBizId);
    expect(convAudit).toBeDefined();

    const blockedReset = await activateEligibleSevenDayTrial(db, { businessId: trialBizId });
    expect(blockedReset.activated).toBe(false);
    expect(blockedReset.alreadyConsumed).toBe(true);

    // Direct pay_now registration remains supported cleanly
    const directPayRes = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Direct Pay Bistro',
        category: 'Restaurants',
        address: '5 Marina',
        city: 'Lagos',
        ownerName: 'Emeka Direct',
        ownerEmail: 'emeka.direct@bistro.test',
        ownerPassword: 'DirectPassword123',
        ownerDateOfBirth: '1988-05-14',
        startMode: 'pay_now',
        planCode: 'essential',
      })
    );
    expect(directPayRes.status).toBe(201);
    const directData = await directPayRes.json();
    expect(directData.subscription.status).toBe('pending_payment');
    expect(directData.subscription.requiresPayment).toBe(true);
    expect(directData.subscription.invoice.planName).toContain('Essential');

    // Super Admin overview trial KPIs + filter + extend_trial & review_trial governance actions
    const ovRes = await superAdminOverviewGet(
      makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, superAdminCookie)
    );
    expect(ovRes.status).toBe(200);
    const ov = await ovRes.json();
    expect(ov.kpis.expiredTrials).toBeGreaterThanOrEqual(1); // multiPropBiz2Id expired at +7d sweep
    expect(ov.kpis.convertedTrialsCount).toBeGreaterThanOrEqual(1);
    expect(ov.kpis.flaggedTrialClaims).toBeGreaterThanOrEqual(2); // multiPropBiz2Id + capped duplicates
    expect(ov.kpis.trialConversionRatePct).toBeGreaterThan(0);

    // Extend multi-property trial #2 by 5 days -> moves back to activeTrials
    const extRes = await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${multiPropBiz2Id}`,
        'PATCH',
        { action: 'extend_trial', extendDays: 5, reason: 'Owner verified multiple properties cleanly' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: multiPropBiz2Id }) }
    );
    expect(extRes.status).toBe(200);

    const ovAfterExtRes = await superAdminOverviewGet(
      makeJsonReq('http://localhost/api/super-admin/overview?status=trial_active', 'GET', undefined, superAdminCookie)
    );
    expect(ovAfterExtRes.status).toBe(200);
    const ovAfterExt = await ovAfterExtRes.json();
    expect(ovAfterExt.kpis.activeTrials).toBeGreaterThanOrEqual(1);
    expect(ovAfterExt.businesses.some((b: { id: string }) => b.id === multiPropBiz2Id)).toBe(true);

    // Verify all admin trial actions created audit logs
    const extAudit = await db
      .prepare(`SELECT action FROM audit_logs WHERE business_id = ? AND action = 'platform_subscription_extend_trial'`)
      .get(multiPropBiz2Id);
    expect(extAudit).toBeDefined();

    // Review flagged claim #3 -> approve, flagged claim #4 -> reject
    const approveClaimRes = await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${multiPropBiz3Id}`,
        'PATCH',
        { action: 'review_trial', reviewDecision: 'approve', reason: 'Verified multi-branch restaurant owner' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: multiPropBiz3Id }) }
    );
    expect(approveClaimRes.status).toBe(200);

    const rejectClaimRes = await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${excessiveBiz4Id}`,
        'PATCH',
        { action: 'review_trial', reviewDecision: 'reject', reason: 'Duplicate abuse account confirmed' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: excessiveBiz4Id }) }
    );
    expect(rejectClaimRes.status).toBe(200);
  });
});
