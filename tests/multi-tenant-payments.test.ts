import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NextRequest } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-os-payments-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'multi-tenant-payments-test-secret';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as registerCustomerRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as managerProductsPost } from '@/app/api/manager/products/route';
import { GET as paymentSettingsGet, POST as paymentSettingsPost } from '@/app/api/manager/payments/settings/route';
import { GET as checkoutOptionsGet } from '@/app/api/customer/checkout-options/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as customerVerifyPost } from '@/app/api/customer/payments/verify/route';
import { POST as customerBankTransferPost } from '@/app/api/customer/payments/bank-transfer/route';
import { POST as customerVirtualAccPost } from '@/app/api/customer/payments/virtual-account/route';
import { GET as accountantDashboardGet } from '@/app/api/accountant/dashboard/route';
import { POST as accountantTransferReviewPost } from '@/app/api/accountant/transfers/review/route';
import { POST as webhookPost } from '@/app/api/webhooks/payments/[provider]/route';

function reqWithCookie(url: string, method: string, body?: unknown, cookie?: string): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('Multi-Tenant Payment Gateway & Individual Bank Account Configuration (17 Scenarios)', () => {
  let hotelAId = '';
  let hotelABranchId = '';
  let hotelACeoCookie = '';
  let hotelAAccountantCookie = '';
  let hotelAKitchenCookie = '';
  let hotelAMealId = '';
  let hotelABankId = '';

  let restBId = '';
  let restBBranchId = '';
  let restBCeoCookie = '';
  let restBAccountantCookie = '';
  let restBMealId = '';

  let clubCId = '';
  let clubCCeoCookie = '';
  let clubCBankId = '';

  let customerCookie = '';

  const hotelAPaystackWebhookSecret = 'whsec_hotel_a_secret_999';
  const restBPaystackWebhookSecret = 'whsec_rest_b_secret_777';

  beforeAll(async () => {
    const db = await getDb();
    const pwHash = hashPassword('StaffPass123!');

    // Register Hotel A
    const regA = await (
      await registerBusinessRoute(
        reqWithCookie('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Hotel Alpha Lagos',
          category: 'Hotels',
          address: '1 Ocean Drive',
          city: 'Lagos',
          country: 'Nigeria',
          ownerName: 'CEO Hotel A',
          ownerEmail: 'ceo@hotela.test',
          ownerPassword: 'Password123!',
          ownerDateOfBirth: '1988-05-14',
        })
      )
    ).json();
    hotelAId = regA.business.id;
    hotelABranchId = regA.business.primaryBranchId;
    hotelACeoCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'ceo@hotela.test', password: 'Password123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;

    const deptsA = (await db.prepare(`SELECT id, type FROM departments WHERE business_id = ?`).all(hotelAId)) as Array<{ id: string; type: string }>;
    const kitAId = deptsA.find((d) => d.type === 'kitchen')!.id;

    const mgrA = newId('usr');
    await db.prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES (?, 'mgr@hotela.test', ?, 'Hotel A Manager', 'staff')`).run(mgrA, pwHash);
    await db.prepare(`INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json) VALUES (?, ?, ?, ?, NULL, 'manager', 'HA-MGR', ?)`).run(
      newId('emp'),
      mgrA,
      hotelAId,
      hotelABranchId,
      JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager)
    );
    const hotelAManagerCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'mgr@hotela.test', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;

    hotelAMealId = (
      await (
        await managerProductsPost(
          reqWithCookie(
            'http://localhost/api/manager/products',
            'POST',
            { kind: 'product', departmentId: kitAId, name: 'Hotel A Breakfast', productType: 'prepared_food', unit: 'plate', purchasePrice: 2000, sellingPrice: 10000, openingQty: 100 },
            hotelAManagerCookie
          )
        )
      ).json()
    ).id;

    // Hotel A Accountant & Kitchen Staff
    const accA = newId('usr');
    await db.prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES (?, 'acc@hotela.test', ?, 'Hotel A Accountant', 'staff')`).run(accA, pwHash);
    await db.prepare(`INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json) VALUES (?, ?, ?, ?, NULL, 'accountant', 'HA-ACC', ?)`).run(
      newId('emp'),
      accA,
      hotelAId,
      hotelABranchId,
      JSON.stringify(ROLE_DEFAULT_PERMISSIONS.accountant)
    );
    hotelAAccountantCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'acc@hotela.test', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;

    const kitUserA = newId('usr');
    await db.prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES (?, 'kit@hotela.test', ?, 'Hotel A Chef', 'staff')`).run(kitUserA, pwHash);
    await db.prepare(`INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json) VALUES (?, ?, ?, ?, ?, 'kitchen', 'HA-KIT', ?)`).run(
      newId('emp'),
      kitUserA,
      hotelAId,
      hotelABranchId,
      kitAId,
      JSON.stringify(ROLE_DEFAULT_PERMISSIONS.kitchen)
    );
    hotelAKitchenCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'kit@hotela.test', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;

    // Register Restaurant B
    const regB = await (
      await registerBusinessRoute(
        reqWithCookie('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Restaurant Beta Abuja',
          category: 'Restaurants',
          address: '5 Maitama Blvd',
          city: 'Abuja',
          country: 'Nigeria',
          ownerName: 'CEO Rest B',
          ownerEmail: 'ceo@restb.test',
          ownerPassword: 'Password123!',
          ownerDateOfBirth: '1988-05-14',
        })
      )
    ).json();
    restBId = regB.business.id;
    restBBranchId = regB.business.primaryBranchId;
    restBCeoCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'ceo@restb.test', password: 'Password123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;

    const deptsB = (await db.prepare(`SELECT id, type FROM departments WHERE business_id = ?`).all(restBId)) as Array<{ id: string; type: string }>;
    const kitBId = deptsB.find((d) => d.type === 'kitchen')!.id;
    const mgrB = newId('usr');
    await db.prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES (?, 'mgr@restb.test', ?, 'Rest B Manager', 'staff')`).run(mgrB, pwHash);
    await db.prepare(`INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json) VALUES (?, ?, ?, ?, NULL, 'manager', 'RB-MGR', ?)`).run(
      newId('emp'),
      mgrB,
      restBId,
      restBBranchId,
      JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager)
    );
    const restBManagerCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'mgr@restb.test', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;

    restBMealId = (
      await (
        await managerProductsPost(
          reqWithCookie(
            'http://localhost/api/manager/products',
            'POST',
            { kind: 'product', departmentId: kitBId, name: 'Rest B Grill', productType: 'prepared_food', unit: 'plate', purchasePrice: 1500, sellingPrice: 8000, openingQty: 100 },
            restBManagerCookie
          )
        )
      ).json()
    ).id;

    const accB = newId('usr');
    await db.prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES (?, 'acc@restb.test', ?, 'Rest B Accountant', 'staff')`).run(accB, pwHash);
    await db.prepare(`INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json) VALUES (?, ?, ?, ?, NULL, 'accountant', 'RB-ACC', ?)`).run(
      newId('emp'),
      accB,
      restBId,
      restBBranchId,
      JSON.stringify(ROLE_DEFAULT_PERMISSIONS.accountant)
    );
    restBAccountantCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'acc@restb.test', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;

    // Register Club C
    const regC = await (
      await registerBusinessRoute(
        reqWithCookie('http://localhost/api/businesses/register', 'POST', {
          businessName: 'Club Charlie Lounge',
          category: 'Clubs',
          address: '99 Admiralty Way',
          city: 'Lagos',
          country: 'Nigeria',
          ownerName: 'CEO Club C',
          ownerEmail: 'ceo@clubc.test',
          ownerPassword: 'Password123!',
          ownerDateOfBirth: '1988-05-14',
        })
      )
    ).json();
    clubCId = regC.business.id;
    clubCCeoCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'ceo@clubc.test', password: 'Password123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;

    // Register Customer
    await registerCustomerRoute(
      reqWithCookie('http://localhost/api/auth/register', 'POST', {
        fullName: 'Chinedu Customer',
        email: 'chinedu@cust.test',
        phone: '+2348099990001',
        password: 'CustomerPass123!',
      })
    );
    customerCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'chinedu@cust.test', password: 'CustomerPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1-5 & 12-14 & 17. Connects Paystack (Hotel A & Rest B independently), rejects Flutterwave, Bank Accounts (Hotel A & Club C), toggles methods, encrypts & isolates secrets, rejects invalid creds & unauth users, audits changes', async () => {
    const db = await getDb();

    // 12. Invalid Paystack credentials rejected (wrong prefix & test key in live mode)
    const badCreds1 = await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'save_gateway', provider: 'paystack', mode: 'test', publicKey: 'invalid-pk', secretKey: 'invalid-sk' },
        hotelACeoCookie
      )
    );
    expect(badCreds1.status).toBe(400);

    const badCredsLiveMismatch = await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'save_gateway', provider: 'paystack', mode: 'live', publicKey: 'pk_test_1234567890', secretKey: 'sk_test_sandbox_1234567890' },
        hotelACeoCookie
      )
    );
    expect(badCredsLiveMismatch.status).toBe(400);

    // 1. Hotel A connects its own Paystack account (test mode) & stores encrypted secret
    const psSave = await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'save_gateway',
          provider: 'paystack',
          mode: 'test',
          publicKey: 'pk_test_hotela_public_987654321',
          secretKey: 'sk_test_hotela_sandbox_secret_12345',
          webhookSecret: hotelAPaystackWebhookSecret,
          isEnabled: true,
          supportsVirtualAccounts: true,
        },
        hotelACeoCookie
      )
    );
    expect(psSave.status).toBe(200);
    const psRow = (await db.prepare(`SELECT * FROM payment_provider_configs WHERE business_id = ? AND provider = 'paystack'`).get(hotelAId)) as Record<string, unknown>;
    expect(String(psRow.secret_key_encrypted)).toMatch(/^v1:/);
    expect(String(psRow.secret_key_encrypted)).not.toContain('sk_test_hotela');
    expect(psRow.connection_status).toBe('verified');

    // 2. Flutterwave is rejected cleanly; Restaurant B connects its own independent Paystack account
    const flwSave = await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'save_gateway',
          provider: 'flutterwave',
          mode: 'test',
          publicKey: 'FLWPUBK_TEST-restb-123456',
          secretKey: 'FLWSECK_TEST-restb-sandbox-987654',
          isEnabled: true,
        },
        restBCeoCookie
      )
    );
    expect(flwSave.status).toBe(400);

    const psSaveB = await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'save_gateway',
          provider: 'paystack',
          mode: 'test',
          publicKey: 'pk_test_restb_public_123456',
          secretKey: 'sk_test_restb_sandbox_987654',
          webhookSecret: restBPaystackWebhookSecret,
          isEnabled: true,
        },
        restBCeoCookie
      )
    );
    expect(psSaveB.status).toBe(200);

    // 5. Restaurant B temporarily disables Paystack
    const disablePs = await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'update_payment_method', methodKey: 'paystack', isEnabled: false },
        restBCeoCookie
      )
    );
    expect(disablePs.status).toBe(200);

    // 3-4. Club C adds its own bank account; Hotel A adds its bank account & activates bank transfer + virtual accounts
    const bnkCRes = await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'add_bank_account',
          bankName: 'GTBank',
          accountName: 'Club Charlie Lounge Ltd',
          accountNumber: '0987654321',
          purpose: 'main',
          isDefault: true,
        },
        clubCCeoCookie
      )
    );
    expect(bnkCRes.status).toBe(201);
    clubCBankId = (await bnkCRes.json()).id;

    const bnkARes = await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        {
          action: 'add_bank_account',
          bankName: 'Zenith Bank',
          accountName: 'Hotel Alpha Nigeria Ltd',
          accountNumber: '1234567890',
          purpose: 'main',
          isDefault: true,
        },
        hotelACeoCookie
      )
    );
    expect(bnkARes.status).toBe(201);
    hotelABankId = (await bnkARes.json()).id;

    await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'update_payment_method', methodKey: 'bank_transfer', isEnabled: true },
        hotelACeoCookie
      )
    );
    await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'update_payment_method', methodKey: 'virtual_account', isEnabled: true },
        hotelACeoCookie
      )
    );

    // 13. Unauthorized staff (Kitchen Chef) & Customer blocked from viewing or editing Payment Settings (403)
    const kitchenTry = await paymentSettingsGet(
      reqWithCookie('http://localhost/api/manager/payments/settings', 'GET', undefined, hotelAKitchenCookie)
    );
    expect(kitchenTry.status).toBe(403);

    const custTry = await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'add_bank_account', bankName: 'Hack', accountName: 'X', accountNumber: '1111111111' },
        customerCookie
      )
    );
    expect(custTry.status).toBe(403);

    // 14. Settings API never returns plaintext secrets AND isolates business A from business B & Club C
    const hotelASettings = await (
      await paymentSettingsGet(reqWithCookie('http://localhost/api/manager/payments/settings', 'GET', undefined, hotelACeoCookie))
    ).json();
    expect(JSON.stringify(hotelASettings)).not.toContain('sk_test_hotela_sandbox_secret_12345');
    expect(JSON.stringify(hotelASettings)).not.toContain(hotelAPaystackWebhookSecret);
    expect(hotelASettings.bankAccounts.some((b: { id: string }) => b.id === clubCBankId)).toBe(false);

    // 17. Credential & method changes logged in audit_logs WITHOUT secret key values
    const audits = (await db.prepare(`SELECT * FROM audit_logs WHERE business_id = ?`).all(hotelAId)) as Array<{ action: string; new_value_json: string }>;
    expect(audits.some((a) => a.action === 'payment_gateway_credentials_updated')).toBe(true);
    expect(JSON.stringify(audits)).not.toContain('sk_test_hotela_sandbox_secret_12345');
  });

  it('6-10 & 16. Enforces per-business checkout options, routes Hotel A vs Rest B destinations, isolates Accountant dashboards, blocks failed payments & blocks test mode from live', async () => {
    // 6. Customer checkout options only expose each business's configured methods & bank accounts
    const optA = await (
      await checkoutOptionsGet(new NextRequest(`http://localhost/api/customer/checkout-options?businessId=${hotelAId}`))
    ).json();
    expect(optA.defaultBankAccount.account_number).toBe('1234567890');
    expect(optA.methods.find((m: { key: string }) => m.key === 'paystack').enabled).toBe(true);
    expect(optA.methods.find((m: { key: string }) => m.key === 'bank_transfer').enabled).toBe(true);

    const optB = await (
      await checkoutOptionsGet(new NextRequest(`http://localhost/api/customer/checkout-options?businessId=${restBId}`))
    ).json();
    expect(optB.defaultBankAccount).toBeNull();
    expect(optB.methods.find((m: { key: string }) => m.key === 'paystack').enabled).toBe(false);
    expect(optB.methods.find((m: { key: string }) => m.key === 'flutterwave')).toBeUndefined();

    // Restaurant B rejects Paystack checkout since it was disabled (400 PAYMENT_METHOD_DISABLED)
    const blockedPsOrder = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: restBId,
          branchId: restBBranchId,
          orderType: 'takeaway',
          paymentChoice: 'online_paystack',
          items: [{ productId: restBMealId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(blockedPsOrder.status).toBe(400);

    // 16. Test-mode Paystack account on Hotel A cannot initialize a LIVE transaction
    const testInLiveOrder = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: hotelAId,
          branchId: hotelABranchId,
          orderType: 'takeaway',
          paymentChoice: 'online_paystack',
          requestedMode: 'live',
          items: [{ productId: hotelAMealId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(testInLiveOrder.status).toBe(400);

    // 7 & 10. Hotel A Paystack order -> failed verification stays UNPAID; verified succeeds & settles to Hotel A's bank account
    const ordARes = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: hotelAId,
          branchId: hotelABranchId,
          orderType: 'takeaway',
          paymentChoice: 'online_paystack',
          items: [{ productId: hotelAMealId, quantity: 1 }], // 10,000 + 7.5% + 5% = 11,250
        },
        customerCookie
      )
    );
    expect(ordARes.status).toBe(201);
    const ordA = await ordARes.json();

    const failVer = await customerVerifyPost(
      reqWithCookie(
        'http://localhost/api/customer/payments/verify',
        'POST',
        { orderId: ordA.orderId, provider: 'paystack', gatewayRef: ordA.paymentGateway.reference, simulatedSuccess: false },
        customerCookie
      )
    );
    expect(failVer.status).toBe(402);

    const okVerA = await customerVerifyPost(
      reqWithCookie(
        'http://localhost/api/customer/payments/verify',
        'POST',
        { orderId: ordA.orderId, provider: 'paystack', gatewayRef: ordA.paymentGateway.reference, confirmSandbox: true },
        customerCookie
      )
    );
    expect(okVerA.status).toBe(200);

    // 8. Restaurant B re-enables its own Paystack account -> order & verified settlement
    const enablePsB = await paymentSettingsPost(
      reqWithCookie(
        'http://localhost/api/manager/payments/settings',
        'POST',
        { action: 'update_payment_method', methodKey: 'paystack', isEnabled: true },
        restBCeoCookie
      )
    );
    expect(enablePsB.status).toBe(200);

    const ordBRes = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: restBId,
          branchId: restBBranchId,
          orderType: 'takeaway',
          paymentChoice: 'online_paystack',
          items: [{ productId: restBMealId, quantity: 1 }], // 8,000 + 7.5% + 5% = 9,000
        },
        customerCookie
      )
    );
    expect(ordBRes.status).toBe(201);
    const ordB = await ordBRes.json();

    const okVerB = await customerVerifyPost(
      reqWithCookie(
        'http://localhost/api/customer/payments/verify',
        'POST',
        { orderId: ordB.orderId, provider: 'paystack', gatewayRef: ordB.paymentGateway.reference, confirmSandbox: true },
        customerCookie
      )
    );
    expect(okVerB.status).toBe(200);

    // 9. Accountant Dashboards show strictly each business's own payments & receiving bank account
    const accADash = await (
      await accountantDashboardGet(reqWithCookie('http://localhost/api/accountant/dashboard', 'GET', undefined, hotelAAccountantCookie))
    ).json();
    const accBDash = await (
      await accountantDashboardGet(reqWithCookie('http://localhost/api/accountant/dashboard', 'GET', undefined, restBAccountantCookie))
    ).json();

    expect(accADash.kpis.totalReceivedToday).toBe(11250);
    expect(accADash.payments[0].bank_account_id).toBe(hotelABankId);
    expect(accBDash.kpis.totalReceivedToday).toBe(9000);
    expect(accBDash.payments[0].gateway_used).toBe('paystack');
    expect(accADash.payments.some((p: { business_id: string }) => p.business_id === restBId)).toBe(false);
  });

  it('11 & 15. Verifies bank transfer workflow (not PAID until Accountant approves) + Webhook HMAC verification & duplicate webhook idempotency', async () => {
    const db = await getDb();

    // 15. Customer places Bank Transfer order at Hotel A -> submits transfer confirmation -> still UNPAID until Accountant verifies
    const trfOrd = await (
      await customerOrdersPost(
        reqWithCookie(
          'http://localhost/api/customer/orders',
          'POST',
          {
            businessId: hotelAId,
            branchId: hotelABranchId,
            orderType: 'takeaway',
            paymentChoice: 'bank_transfer',
            items: [{ productId: hotelAMealId, quantity: 1 }], // 11,250
          },
          customerCookie
        )
      )
    ).json();

    const subRes = await customerBankTransferPost(
      reqWithCookie(
        'http://localhost/api/customer/payments/bank-transfer',
        'POST',
        {
          orderId: trfOrd.orderId,
          bankAccountId: hotelABankId,
          transferReference: 'NIP-SESSION-889900',
          senderName: 'Chinedu Transfer',
          evidenceNote: 'Uploaded screenshot note',
        },
        customerCookie
      )
    );
    expect(subRes.status).toBe(201);
    const subJson = await subRes.json();
    expect(subJson.status).toBe('awaiting_verification');
    expect(subJson.paid).toBe(false);

    // Order is STILL unpaid!
    const ordBeforeReview = (await db.prepare(`SELECT payment_status FROM orders WHERE id = ?`).get(trfOrd.orderId)) as { payment_status: string };
    expect(ordBeforeReview.payment_status).toBe('unpaid');

    // Cross-tenant Accountant B cannot approve Hotel A's transfer submission (404)
    const crossReview = await accountantTransferReviewPost(
      reqWithCookie(
        'http://localhost/api/accountant/transfers/review',
        'POST',
        { submissionId: subJson.submissionId, action: 'approve' },
        restBAccountantCookie
      )
    );
    expect(crossReview.status).toBe(404);

    // Hotel A Accountant verifies & settles transfer
    const okReview = await accountantTransferReviewPost(
      reqWithCookie(
        'http://localhost/api/accountant/transfers/review',
        'POST',
        { submissionId: subJson.submissionId, action: 'approve', reviewNotes: 'Confirmed on Zenith statement' },
        hotelAAccountantCookie
      )
    );
    expect(okReview.status).toBe(200);
    expect((await okReview.json()).paid).toBe(true);

    const ordAfterReview = (await db.prepare(`SELECT payment_status FROM orders WHERE id = ?`).get(trfOrd.orderId)) as { payment_status: string };
    expect(ordAfterReview.payment_status).toBe('paid');

    // 11. Virtual Account + Paystack Authenticated Webhook + Duplicate Webhook Idempotency
    const vaOrd = await (
      await customerOrdersPost(
        reqWithCookie(
          'http://localhost/api/customer/orders',
          'POST',
          {
            businessId: hotelAId,
            branchId: hotelABranchId,
            orderType: 'takeaway',
            paymentChoice: 'virtual_account',
            items: [{ productId: hotelAMealId, quantity: 1 }], // 11,250
          },
          customerCookie
        )
      )
    ).json();

    const vaRes = await customerVirtualAccPost(
      reqWithCookie('http://localhost/api/customer/payments/virtual-account', 'POST', { orderId: vaOrd.orderId }, customerCookie)
    );
    expect(vaRes.status).toBe(201);
    const vaJson = await vaRes.json();
    const txRef = vaJson.virtualAccount.transaction_ref;

    const webhookBody = JSON.stringify({
      event: 'charge.success',
      data: {
        reference: txRef,
        amount: 1125000, // kobo
        status: 'success',
        metadata: { businessId: hotelAId, orderId: vaOrd.orderId, folioId: vaOrd.folioId },
      },
    });
    const validSig = crypto.createHmac('sha512', hotelAPaystackWebhookSecret).update(webhookBody).digest('hex');

    // Forged signature rejected (401)
    const forgedWh = await webhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': 'forged_sig' },
        body: webhookBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(forgedWh.status).toBe(401);

    // Valid signature settles order
    const okWh1 = await webhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': validSig },
        body: webhookBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(okWh1.status).toBe(200);
    expect((await okWh1.json()).deduplicated).toBe(false);

    // Duplicate webhook replay does NOT create duplicate payment
    const okWh2 = await webhookPost(
      new NextRequest('http://localhost/api/webhooks/payments/paystack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': validSig },
        body: webhookBody,
      }),
      { params: Promise.resolve({ provider: 'paystack' }) }
    );
    expect(okWh2.status).toBe(200);
    expect((await okWh2.json()).deduplicated).toBe(true);

    const payCountForVaOrd = (
      (await db.prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE folio_id = ?`).get(vaOrd.folioId)) as { cnt: number }
    ).cnt;
    expect(payCountForVaOrd).toBe(1);
  });
});
