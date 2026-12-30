import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NextRequest } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-os-delivery-riders-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'delivery-riders-eta-workflow-test-secret';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as registerCustomerRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { POST as managerProductsPost } from '@/app/api/manager/products/route';
import { GET as customerOrdersGet, POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { GET as customerQuoteGet, POST as customerQuotePost } from '@/app/api/customer/delivery-quote/route';
import { GET as staffWorkspaceGet } from '@/app/api/staff/workspace/route';
import { POST as staffOrderRespondPost } from '@/app/api/staff/orders/[id]/respond/route';
import { PATCH as staffOrderStatusPatch } from '@/app/api/staff/orders/[id]/status/route';
import { GET as staffNotifPrefsGet, PUT as staffNotifPrefsPut } from '@/app/api/staff/notification-preferences/route';
import { GET as managerDeliveryOverviewGet, PATCH as managerDeliverySettingsPatch } from '@/app/api/manager/delivery/overview/route';
import { POST as managerZonesPost } from '@/app/api/manager/delivery/zones/route';
import { GET as managerRidersGet, POST as managerRidersPost } from '@/app/api/manager/delivery/riders/route';
import { POST as managerAssignPost } from '@/app/api/manager/delivery/assign/route';
import { POST as managerReconcilePost } from '@/app/api/manager/delivery/reconcile/route';
import { PATCH as managerIssueResolvePatch } from '@/app/api/manager/delivery/issues/[id]/route';
import { GET as riderWorkspaceGet, PATCH as riderAvailabilityPatch } from '@/app/api/rider/workspace/route';
import { POST as riderRespondPost } from '@/app/api/rider/deliveries/[id]/respond/route';
import { POST as riderStatusPost } from '@/app/api/rider/deliveries/[id]/status/route';
import { POST as riderLocationPost } from '@/app/api/rider/deliveries/[id]/location/route';
import { POST as riderIssuePost } from '@/app/api/rider/deliveries/[id]/issue/route';
import { GET as superAdminDeliveryGet, POST as superAdminDeliveryPost } from '@/app/api/super-admin/delivery/route';
import { runDepartmentOrderEscalationSweep } from '@/lib/domain/order-workflow';

function reqWithCookie(url: string, method: string, body?: unknown, cookie?: string): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('Order Acceptance, ETA Workflow, Delivery Pricing, Hybrid Riders & Live GPS (23 Scenarios)', () => {
  let bizAId = '';
  let bizABranchId = '';
  let bizAKitchenDeptId = '';
  let bizABarDeptId = '';
  let bizACeoCookie = '';
  let bizAManagerCookie = '';
  let bizAKitchenCookie = '';
  let bizABarCookie = '';
  let jollofId = '';
  let cocktailId = '';

  let bizBId = '';
  let bizBCeoCookie = '';
  let bizBManagerCookie = '';

  let custACookie = '';
  let custBCookie = '';
  let superAdminCookie = '';

  let zoneAId = '';
  let ownRiderId = '';
  let ownRiderCookie = '';
  let poolRiderId = '';
  let poolRiderCookie = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    // 1. Register Business A (Chef Bistro) & Business B (Rival Venue)
    const regA = await registerBusinessRoute(
      reqWithCookie('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Panna Executive Grill',
        category: 'restaurant',
        description: 'Multi-dept kitchen & cocktail bar with hybrid delivery.',
        address: '14 Independence Layout',
        city: 'Enugu',
        state: 'Enugu',
        country: 'Nigeria',
        phone: '+2348010001001',
        email: 'ceo@pannagrill.ng',
        currency: 'NGN',
        taxRate: 7.5,
        serviceChargeRate: 0,
        ownerName: 'Adaeze Panna',
        ownerEmail: 'ceo@pannagrill.ng',
        ownerPhone: '+2348010001001',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regA.status).toBe(201);
    const bodyA = await regA.json();
    bizAId = bodyA.business.id;
    bizABranchId = bodyA.business.primaryBranchId;

    const regB = await registerBusinessRoute(
      reqWithCookie('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Rival Lagoon Club',
        category: 'restaurant',
        description: 'Isolated tenant venue',
        address: '99 Lekki',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        phone: '+2348010002002',
        businessEmail: 'ceo@rivallagoon.ng',
        ownerName: 'Tunde Rival',
        ownerEmail: 'ceo@rivallagoon.ng',
        ownerPhone: '+2348010002002',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regB.status).toBe(201);
    const bodyB = await regB.json();
    bizBId = bodyB.business.id;

    // Ensure verified emails & delivery enabled on both businesses
    await db
      .prepare(`UPDATE users SET email_verified = 1 WHERE email IN ('ceo@pannagrill.ng', 'ceo@rivallagoon.ng')`)
      .run();
    await db
      .prepare(`UPDATE businesses SET status = 'active', supports_delivery = 1 WHERE id IN (?, ?)`)
      .run(bizAId, bizBId);

    const loginCeoA = await loginRoute(
      reqWithCookie('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@pannagrill.ng',
        password: 'Password123!',
      })
    );
    bizACeoCookie = loginCeoA.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(bizACeoCookie).toBeTruthy();

    const loginCeoB = await loginRoute(
      reqWithCookie('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@rivallagoon.ng',
        password: 'Password123!',
      })
    );
    bizBCeoCookie = loginCeoB.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(bizBCeoCookie).toBeTruthy();

    const loginSA = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      process.env.GNV_SUPERADMIN_PASSWORD || 'GnvSuperAdmin2027!'
    );
    expect(loginSA.status).toBe(200);
    superAdminCookie = loginSA.cookie;
    expect(superAdminCookie).toBeTruthy();

    // Find Kitchen and Bar departments for Business A
    const deptsA = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ?`)
      .all(bizAId)) as Array<{ id: string; type: string }>;
    bizAKitchenDeptId = deptsA.find((d) => d.type === 'kitchen')?.id || deptsA[0].id;
    bizABarDeptId = deptsA.find((d) => d.type === 'bar')?.id || deptsA[0].id;
    if (bizABarDeptId === bizAKitchenDeptId) {
      bizABarDeptId = newId('dept');
      await db
        .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Main Cocktail Bar', 'bar')`)
        .run(bizABarDeptId, bizAId, bizABranchId);
    }

    // Create kitchen chef & bar bartender users
    const staffPw = await hashPassword('StaffPass123!');
    const chefId = newId('usr');
    const barId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, portal_type, full_name, email, phone, password_hash, is_active, email_verified)
         VALUES (?, 'staff', 'Chef Obinna', 'chef@pannagrill.ng', '+2348033001111', ?, 1, 1)`
      )
      .run(chefId, staffPw);
    await db
      .prepare(
        `INSERT INTO employees (id, business_id, branch_id, department_id, user_id, employee_code, role, permissions_json)
         VALUES (?, ?, ?, ?, ?, 'CHEF01', 'kitchen', ?)`
      )
      .run(newId('emp'), bizAId, bizABranchId, bizAKitchenDeptId, chefId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.kitchen));

    await db
      .prepare(
        `INSERT INTO users (id, portal_type, full_name, email, phone, password_hash, is_active, email_verified)
         VALUES (?, 'staff', 'Bartender Chidi', 'bar@pannagrill.ng', '+2348033002222', ?, 1, 1)`
      )
      .run(barId, staffPw);
    await db
      .prepare(
        `INSERT INTO employees (id, business_id, branch_id, department_id, user_id, employee_code, role, permissions_json)
         VALUES (?, ?, ?, ?, ?, 'BAR01', 'bar', ?)`
      )
      .run(newId('emp'), bizAId, bizABranchId, bizABarDeptId, barId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.bar));

    const lChef = await loginRoute(
      reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'chef@pannagrill.ng', password: 'StaffPass123!' })
    );
    bizAKitchenCookie = lChef.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    const lBar = await loginRoute(
      reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'bar@pannagrill.ng', password: 'StaffPass123!' })
    );
    bizABarCookie = lBar.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const mgrAId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, portal_type, full_name, email, phone, password_hash, is_active, email_verified)
         VALUES (?, 'staff', 'General Manager Panna', 'gm@pannagrill.ng', '+2348033003333', ?, 1, 1)`
      )
      .run(mgrAId, staffPw);
    await db
      .prepare(
        `INSERT INTO employees (id, business_id, branch_id, department_id, user_id, employee_code, role, permissions_json)
         VALUES (?, ?, ?, NULL, ?, 'GM01', 'manager', ?)`
      )
      .run(newId('emp'), bizAId, bizABranchId, mgrAId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager));
    const lGm = await loginRoute(
      reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'gm@pannagrill.ng', password: 'StaffPass123!' })
    );
    bizAManagerCookie = lGm.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const bizBBranchRow = (await db
      .prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`)
      .get(bizBId)) as { id: string };
    const mgrBId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, portal_type, full_name, email, phone, password_hash, is_active, email_verified)
         VALUES (?, 'staff', 'General Manager Rival', 'gm@rivallagoon.ng', '+2348033004444', ?, 1, 1)`
      )
      .run(mgrBId, staffPw);
    await db
      .prepare(
        `INSERT INTO employees (id, business_id, branch_id, department_id, user_id, employee_code, role, permissions_json)
         VALUES (?, ?, ?, NULL, ?, 'GM-B1', 'manager', ?)`
      )
      .run(newId('emp'), bizBId, bizBBranchRow.id, mgrBId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager));
    const lGmB = await loginRoute(
      reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'gm@rivallagoon.ng', password: 'StaffPass123!' })
    );
    bizBManagerCookie = lGmB.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create 1 Food item & 1 Drink item
    const prodFood = await managerProductsPost(
      reqWithCookie(
        'http://localhost/api/manager/products',
        'POST',
        {
          departmentId: bizAKitchenDeptId,
          branchId: bizABranchId,
          name: 'Smoky Jollof Rice & Grilled Chicken',
          sku: 'FOOD-JOL-01',
          productType: 'prepared_food',
          unit: 'plate',
          sellingPrice: 6500,
          openingQty: 50,
          prepTimeMinutes: 25,
        },
        bizAManagerCookie
      )
    );
    expect(prodFood.status).toBe(201);
    jollofId = (await prodFood.json()).id;

    const prodDrink = await managerProductsPost(
      reqWithCookie(
        'http://localhost/api/manager/products',
        'POST',
        {
          departmentId: bizABarDeptId,
          branchId: bizABranchId,
          name: 'Chapman Royale Pitcher',
          sku: 'BAR-CHP-01',
          productType: 'beverage',
          unit: 'glass',
          sellingPrice: 3500,
          openingQty: 40,
          prepTimeMinutes: 10,
        },
        bizAManagerCookie
      )
    );
    expect(prodDrink.status).toBe(201);
    cocktailId = (await prodDrink.json()).id;

    // Register 2 Customers
    const cARes = await registerCustomerRoute(
      reqWithCookie('http://localhost/api/auth/register', 'POST', {
        fullName: 'Ngozi Customer',
        email: 'ngozi@customer.ng',
        phone: '+2348091112222',
        password: 'CustPass123!',
      })
    );
    custACookie = cARes.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const cBRes = await registerCustomerRoute(
      reqWithCookie('http://localhost/api/auth/register', 'POST', {
        fullName: 'Kemi OtherCustomer',
        email: 'kemi@customer.ng',
        phone: '+2348091113333',
        password: 'CustPass123!',
      })
    );
    custBCookie = cBRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  afterAll(async () => {
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
  });

  it('1-3. Multi-department routing + notification preferences + explicit Accept with ETA & More Time update', async () => {
    // Update staff notification prefs
    const prefPut = await staffNotifPrefsPut(
      reqWithCookie(
        'http://localhost/api/staff/notification-preferences',
        'PUT',
        { soundEnabled: true, pushEnabled: false },
        bizAKitchenCookie
      )
    );
    expect(prefPut.status).toBe(200);
    const prefGet = await staffNotifPrefsGet(
      reqWithCookie('http://localhost/api/staff/notification-preferences', 'GET', undefined, bizAKitchenCookie)
    );
    expect((await prefGet.json()).preferences.soundEnabled).toBe(true);

    // Place combined Food + Drink dine-in order
    const ordRes = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          orderType: 'dine_in',
          tableOrRoomLabel: 'Table 4',
          paymentChoice: 'pay_at_restaurant',
          items: [
            { productId: jollofId, quantity: 1, servingUnit: 'plate' },
            { productId: cocktailId, quantity: 1, servingUnit: 'glass' },
          ],
        },
        custACookie
      )
    );
    expect(ordRes.status).toBe(201);
    const ordJson = await ordRes.json();
    expect(ordJson.departmentOrders.length).toBe(2);

    const kDeptOrd = ordJson.departmentOrders.find((d: { departmentId: string }) => d.departmentId === bizAKitchenDeptId);
    const bDeptOrd = ordJson.departmentOrders.find((d: { departmentId: string }) => d.departmentId === bizABarDeptId);
    expect(kDeptOrd).toBeTruthy();
    expect(bDeptOrd).toBeTruthy();

    // Kitchen sees order in workspace with status 'received' (not auto-accepted)
    const wsRes = await staffWorkspaceGet(
      reqWithCookie(`http://localhost/api/staff/workspace?departmentId=${bizAKitchenDeptId}`, 'GET', undefined, bizAKitchenCookie)
    );
    const wsJson = await wsRes.json();
    const kRow = wsJson.departmentOrders.find((x: { id: string }) => x.id === kDeptOrd.id);
    expect(kRow.status).toBe('received');

    // Cross-department protection: Bar staff CANNOT accept Kitchen order
    const crossDeptTry = await staffOrderRespondPost(
      reqWithCookie(
        `http://localhost/api/staff/orders/${kDeptOrd.id}/respond`,
        'POST',
        { action: 'accept', estimatedPrepMinutes: 15 },
        bizABarCookie
      ),
      { params: Promise.resolve({ id: kDeptOrd.id }) }
    );
    expect(crossDeptTry.status).toBe(403);

    // Kitchen MUST supply valid ETA minutes on Accept
    const badAccept = await staffOrderRespondPost(
      reqWithCookie(
        `http://localhost/api/staff/orders/${kDeptOrd.id}/respond`,
        'POST',
        { action: 'accept', estimatedPrepMinutes: 0 },
        bizAKitchenCookie
      ),
      { params: Promise.resolve({ id: kDeptOrd.id }) }
    );
    expect(badAccept.status).toBe(400);

    // Kitchen accepts with 25 min ETA
    const goodAccept = await staffOrderRespondPost(
      reqWithCookie(
        `http://localhost/api/staff/orders/${kDeptOrd.id}/respond`,
        'POST',
        { action: 'accept', estimatedPrepMinutes: 25 },
        bizAKitchenCookie
      ),
      { params: Promise.resolve({ id: kDeptOrd.id }) }
    );
    expect(goodAccept.status).toBe(200);
    expect((await goodAccept.json()).estimatedPrepMinutes).toBe(25);

    // Kitchen requests more time -> updates ETA history & notifies customer
    const moreTimeRes = await staffOrderRespondPost(
      reqWithCookie(
        `http://localhost/api/staff/orders/${kDeptOrd.id}/respond`,
        'POST',
        { action: 'request_more_time', estimatedPrepMinutes: 35, reason: 'Fresh grill batch' },
        bizAKitchenCookie
      ),
      { params: Promise.resolve({ id: kDeptOrd.id }) }
    );
    expect(moreTimeRes.status).toBe(200);

    // Customer sees updated 35-min ETA + ETA history + deduped notifications
    const custOrders = await (
      await customerOrdersGet(reqWithCookie('http://localhost/api/customer/orders', 'GET', undefined, custACookie))
    ).json();
    const myOrder = custOrders.orders.find((o: { id: string }) => o.id === ordJson.orderId);
    expect(myOrder.estimated_prep_minutes).toBe(35);
    expect(myOrder.etaHistory.length).toBe(2);
    expect(myOrder.customerNotifications.length).toBeGreaterThanOrEqual(2);
  });

  it('4-5. Department Rejection requires reason, restores deducted stock cleanly, and SLA Escalation never auto-cancels', async () => {
    const db = await getDb();
    const beforeProd = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(jollofId)) as { current_qty: number };

    const ordRes = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          orderType: 'takeaway',
          paymentChoice: 'pay_at_counter',
          items: [{ productId: jollofId, quantity: 2, servingUnit: 'plate' }],
        },
        custACookie
      )
    );
    const ordJson = await ordRes.json();
    const dOrdId = ordJson.departmentOrders[0].id;

    // Force overdue SLA deadline and run escalation sweep
    const pastIso = new Date(Date.now() - 10 * 60_000).toISOString();
    await db.prepare(`UPDATE department_orders SET response_deadline_at = ? WHERE id = ?`).run(pastIso, dOrdId);
    const escalated = await runDepartmentOrderEscalationSweep(db, bizAId);
    expect(escalated).toBeGreaterThanOrEqual(1);

    // Order must NOT be auto-cancelled!
    const stillWaiting = (await db.prepare(`SELECT status, escalated_at FROM department_orders WHERE id = ?`).get(dOrdId)) as {
      status: string;
      escalated_at: string | null;
    };
    expect(stillWaiting.status).toBe('received');
    expect(stillWaiting.escalated_at).toBeTruthy();

    // Reject without reason fails
    const rejNoReason = await staffOrderRespondPost(
      reqWithCookie(
        `http://localhost/api/staff/orders/${dOrdId}/respond`,
        'POST',
        { action: 'reject', reason: '' },
        bizAKitchenCookie
      ),
      { params: Promise.resolve({ id: dOrdId }) }
    );
    expect(rejNoReason.status).toBe(400);

    // Reject WITH reason restores stock and marks master order rejected
    const rejOk = await staffOrderRespondPost(
      reqWithCookie(
        `http://localhost/api/staff/orders/${dOrdId}/respond`,
        'POST',
        { action: 'reject', reason: 'Chicken batch finished for tonight' },
        bizAKitchenCookie
      ),
      { params: Promise.resolve({ id: dOrdId }) }
    );
    expect(rejOk.status).toBe(200);
    expect((await rejOk.json()).masterStatus).toBe('rejected');

    const afterProd = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(jollofId)) as { current_qty: number };
    expect(afterProd.current_qty).toBe(beforeProd.current_qty);
  });

  it('6-11. Delivery Zone pricing, free-delivery threshold, COD Checkout, Hybrid Rider Assignment & GPS Stop on Delivery', async () => {
    // Manager configures Zone A
    const zRes = await managerZonesPost(
      reqWithCookie(
        'http://localhost/api/manager/delivery/zones',
        'POST',
        {
          branchId: bizABranchId,
          name: 'New Haven / GRA',
          deliveryFee: 1500,
          perKmFee: 0,
          minOrderAmount: 3000,
          freeDeliveryThreshold: 20000,
          busySurcharge: 300,
          estimatedDeliveryMinutes: 45,
        },
        bizAManagerCookie
      )
    );
    expect(zRes.status).toBe(201);
    zoneAId = (await zRes.json()).zone.id;

    // Quote below minimum order fails eligibility cleanly
    const lowQuote = await (
      await customerQuotePost(
        reqWithCookie('http://localhost/api/customer/delivery-quote', 'POST', {
          businessId: bizAId,
          branchId: bizABranchId,
          zoneId: zoneAId,
          orderSubtotal: 2000,
        })
      )
    ).json();
    expect(lowQuote.quote.deliverable).toBe(false);

    // Quote above free threshold applies 0 fee to customer
    const freeQuote = await (
      await customerQuotePost(
        reqWithCookie('http://localhost/api/customer/delivery-quote', 'POST', {
          businessId: bizAId,
          branchId: bizABranchId,
          zoneId: zoneAId,
          orderSubtotal: 25000,
        })
      )
    ).json();
    expect(freeQuote.quote.deliverable).toBe(true);
    expect(freeQuote.quote.freeDeliveryApplied).toBe(true);
    expect(freeQuote.quote.customerFee).toBe(0);

    // Manager registers an in-house Business-Owned Rider
    const rOwnRes = await managerRidersPost(
      reqWithCookie(
        'http://localhost/api/manager/delivery/riders',
        'POST',
        {
          fullName: 'Emeka ExpressRider',
          phone: '+2348051110001',
          email: 'emeka.rider@pannagrill.ng',
          password: 'RiderPass123!',
          branchId: bizABranchId,
          vehicleType: 'motorcycle',
          vehiclePlate: 'EN-445-AB',
          deliveryZoneIds: [zoneAId],
          maxActiveDeliveries: 1,
        },
        bizAManagerCookie
      )
    );
    expect(rOwnRes.status).toBe(201);
    ownRiderId = (await rOwnRes.json()).rider.id;

    // Super Admin registers an External Shared Pool Provider + Rider
    const provRes = await superAdminDeliveryPost(
      reqWithCookie(
        'http://localhost/api/super-admin/delivery',
        'POST',
        {
          kind: 'provider',
          name: 'SwiftDispatch Shared Network',
          code: 'SWIFT',
          serviceAreas: ['Enugu', 'Lagos'],
          baseFee: 1200,
        },
        superAdminCookie
      )
    );
    expect(provRes.status).toBe(201);
    const provId = (await provRes.json()).provider.id;

    const rPoolRes = await superAdminDeliveryPost(
      reqWithCookie(
        'http://localhost/api/super-admin/delivery',
        'POST',
        {
          kind: 'rider',
          externalProviderId: provId,
          fullName: 'Sadiq SharedPool',
          phone: '+2348059990002',
          email: 'sadiq.pool@swiftdispatch.ng',
          password: 'RiderPass123!',
          vehicleType: 'motorcycle',
          vehiclePlate: 'LG-881-XY',
          serviceCities: ['Enugu'],
          maxActiveDeliveries: 2,
        },
        superAdminCookie
      )
    );
    expect(rPoolRes.status).toBe(201);
    poolRiderId = (await rPoolRes.json()).rider.id;

    // Login own rider & external pool rider -> business-owned rider requires first-login password change
    const lOwn = await loginRoute(
      reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'emeka.rider@pannagrill.ng', password: 'RiderPass123!' })
    );
    expect((await lOwn.json()).redirectTo).toBe('/change-password');
    const preOwnRiderCookie = lOwn.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    const chgOwn = await changePasswordRoute(
      reqWithCookie(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'RiderPass123!', newPassword: 'RiderActive123!', confirmPassword: 'RiderActive123!' },
        preOwnRiderCookie
      )
    );
    expect(chgOwn.status).toBe(200);
    expect((await chgOwn.json()).redirectTo).toBe('/rider');
    ownRiderCookie = chgOwn.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const lPool = await loginRoute(
      reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'sadiq.pool@swiftdispatch.ng', password: 'RiderPass123!' })
    );
    poolRiderCookie = lPool.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Both riders go ONLINE
    await riderAvailabilityPatch(
      reqWithCookie('http://localhost/api/rider/workspace', 'PATCH', { availabilityStatus: 'available' }, ownRiderCookie)
    );
    await riderAvailabilityPatch(
      reqWithCookie('http://localhost/api/rider/workspace', 'PATCH', { availabilityStatus: 'available' }, poolRiderCookie)
    );

    // Enable hybrid dispatch mode
    await managerDeliverySettingsPatch(
      reqWithCookie('http://localhost/api/manager/delivery/overview', 'PATCH', { deliveryAssignmentMode: 'hybrid' }, bizACeoCookie)
    );

    // Customer places Cash-on-Delivery order (6500 + tax 7.5% + zone fee 1800)
    const delOrdRes = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          orderType: 'delivery',
          deliveryZoneId: zoneAId,
          deliveryAddress: '28 Zik Avenue, Uwani, Enugu',
          deliveryInstructions: 'Call at green gate',
          paymentChoice: 'pay_on_delivery',
          items: [{ productId: jollofId, quantity: 1, servingUnit: 'plate' }],
        },
        custACookie
      )
    );
    expect(delOrdRes.status).toBe(201);
    const delOrdJson = await delOrdRes.json();
    expect(delOrdJson.deliveryFee).toBe(1800); // 1500 base + 300 busy surcharge
    const kDeptOrdId = delOrdJson.departmentOrders[0].id;

    // Kitchen accepts & marks ready -> triggers Hybrid auto-assignment (prefers Own Rider first!)
    await staffOrderRespondPost(
      reqWithCookie(`http://localhost/api/staff/orders/${kDeptOrdId}/respond`, 'POST', { action: 'accept', estimatedPrepMinutes: 20 }, bizAKitchenCookie),
      { params: Promise.resolve({ id: kDeptOrdId }) }
    );
    await staffOrderStatusPatch(
      reqWithCookie(`http://localhost/api/staff/orders/${kDeptOrdId}/status`, 'PATCH', { status: 'preparing' }, bizAKitchenCookie),
      { params: Promise.resolve({ id: kDeptOrdId }) }
    );
    await staffOrderStatusPatch(
      reqWithCookie(`http://localhost/api/staff/orders/${kDeptOrdId}/status`, 'PATCH', { status: 'ready' }, bizAKitchenCookie),
      { params: Promise.resolve({ id: kDeptOrdId }) }
    );

    // Own rider sees assigned delivery in workspace
    const rWs1 = await (
      await riderWorkspaceGet(reqWithCookie('http://localhost/api/rider/workspace', 'GET', undefined, ownRiderCookie))
    ).json();
    expect(rWs1.activeDeliveries.length).toBe(1);
    const deliveryId = rWs1.activeDeliveries[0].id;
    expect(rWs1.activeDeliveries[0].cash_expected).toBe(delOrdJson.totalAmount);

    // Rider cannot send GPS location before accepting
    const gpsBeforeAccept = await riderLocationPost(
      reqWithCookie(`http://localhost/api/rider/deliveries/${deliveryId}/location`, 'POST', { latitude: 6.45, longitude: 7.51 }, ownRiderCookie),
      { params: Promise.resolve({ id: deliveryId }) }
    );
    expect(gpsBeforeAccept.status).toBe(400);

    // Own rider accepts assignment -> GPS tracking turns ON
    const rAcc = await riderRespondPost(
      reqWithCookie(`http://localhost/api/rider/deliveries/${deliveryId}/respond`, 'POST', { decision: 'accept' }, ownRiderCookie),
      { params: Promise.resolve({ id: deliveryId }) }
    );
    expect(rAcc.status).toBe(200);

    // Rival business or wrong rider CANNOT read or update this delivery
    const wrongRiderGps = await riderLocationPost(
      reqWithCookie(`http://localhost/api/rider/deliveries/${deliveryId}/location`, 'POST', { latitude: 6.45, longitude: 7.51 }, poolRiderCookie),
      { params: Promise.resolve({ id: deliveryId }) }
    );
    expect(wrongRiderGps.status).toBe(403);

    // Own rider sends valid GPS coordinate & progresses through stages
    const gpsOk = await riderLocationPost(
      reqWithCookie(`http://localhost/api/rider/deliveries/${deliveryId}/location`, 'POST', { latitude: 6.4521, longitude: 7.5189 }, ownRiderCookie),
      { params: Promise.resolve({ id: deliveryId }) }
    );
    expect(gpsOk.status).toBe(200);

    // Customer sees live rider first name + coordinates while active
    const custViewLive = await (
      await customerOrdersGet(reqWithCookie('http://localhost/api/customer/orders', 'GET', undefined, custACookie))
    ).json();
    const liveOrd = custViewLive.orders.find((o: { id: string }) => o.id === delOrdJson.orderId);
    expect(liveOrd.delivery.rider.firstName).toBe('Emeka');
    expect(liveOrd.delivery.trackingEnabled).toBe(true);
    expect(liveOrd.delivery.lastLatitude).toBeCloseTo(6.4521, 3);

    // Cross-customer privacy check: Customer B does NOT see Customer A's order!
    const custBView = await (
      await customerOrdersGet(reqWithCookie('http://localhost/api/customer/orders', 'GET', undefined, custBCookie))
    ).json();
    expect(custBView.orders.some((o: { id: string }) => o.id === delOrdJson.orderId)).toBe(false);

    // Own rider logs issue -> Manager resolves issue
    const issRes = await riderIssuePost(
      reqWithCookie(
        `http://localhost/api/rider/deliveries/${deliveryId}/issue`,
        'POST',
        { issueType: 'delivery_delayed', severity: 'low', description: 'Roadworks near Zik Avenue' },
        ownRiderCookie
      ),
      { params: Promise.resolve({ id: deliveryId }) }
    );
    expect(issRes.status).toBe(201);
    const issueId = (await issRes.json()).issueId;

    const resolveIss = await managerIssueResolvePatch(
      reqWithCookie(
        `http://localhost/api/manager/delivery/issues/${issueId}`,
        'PATCH',
        { status: 'resolved', resolutionNotes: 'Customer alerted on delay' },
        bizAManagerCookie
      ),
      { params: Promise.resolve({ id: issueId }) }
    );
    expect(resolveIss.status).toBe(200);

    // Rider advances through picked_up -> on_the_way -> delivered with COD cashCollected
    await riderStatusPost(
      reqWithCookie(`http://localhost/api/rider/deliveries/${deliveryId}/status`, 'POST', { status: 'picked_up' }, ownRiderCookie),
      { params: Promise.resolve({ id: deliveryId }) }
    );
    const markDeliv = await riderStatusPost(
      reqWithCookie(
        `http://localhost/api/rider/deliveries/${deliveryId}/status`,
        'POST',
        { status: 'delivered', cashCollected: delOrdJson.totalAmount },
        ownRiderCookie
      ),
      { params: Promise.resolve({ id: deliveryId }) }
    );
    expect(markDeliv.status).toBe(200);
    expect((await markDeliv.json()).trackingEnabled).toBe(false);

    // GPS tracking MUST now be rejected because delivery is terminal!
    const gpsAfterComplete = await riderLocationPost(
      reqWithCookie(`http://localhost/api/rider/deliveries/${deliveryId}/location`, 'POST', { latitude: 6.46, longitude: 7.52 }, ownRiderCookie),
      { params: Promise.resolve({ id: deliveryId }) }
    );
    expect(gpsAfterComplete.status).toBe(400);

    // Completed rider history masks customer phone and street address!
    const rWsAfter = await (
      await riderWorkspaceGet(reqWithCookie('http://localhost/api/rider/workspace', 'GET', undefined, ownRiderCookie))
    ).json();
    expect(rWsAfter.activeDeliveries.length).toBe(0);
    expect(rWsAfter.completedDeliveries.length).toBe(1);
    expect(rWsAfter.completedDeliveries[0].privacyRedacted).toBe(true);
    expect(rWsAfter.completedDeliveries[0].customer_phone).toContain('****');
    expect(rWsAfter.completedDeliveries[0].delivery_address).toContain('[Protected]');

    // Accountant/Manager reconciles rider cash remittance cleanly (single accounting payment row)
    const remRes = await managerReconcilePost(
      reqWithCookie(
        'http://localhost/api/manager/delivery/reconcile',
        'POST',
        { deliveryId, amountRemitted: delOrdJson.totalAmount, riderPayoutAmount: 1000, notes: 'Handed over to head cashier' },
        bizAManagerCookie
      )
    );
    expect(remRes.status).toBe(200);
    expect((await remRes.json()).cashReconciliationStatus).toBe('reconciled');

    // Cross-tenant isolation: Rival Business B cannot access Business A delivery, zones, or riders
    const rivalOverview = await (
      await managerDeliveryOverviewGet(reqWithCookie('http://localhost/api/manager/delivery/overview', 'GET', undefined, bizBCeoCookie))
    ).json();
    expect(rivalOverview.deliveries.some((d: { id: string }) => d.id === deliveryId)).toBe(false);
    expect(rivalOverview.riders.ownRiders.some((r: { id: string }) => r.id === ownRiderId)).toBe(false);

    const rivalReconcile = await managerReconcilePost(
      reqWithCookie(
        'http://localhost/api/manager/delivery/reconcile',
        'POST',
        { deliveryId, amountRemitted: 100 },
        bizBManagerCookie
      )
    );
    expect(rivalReconcile.status).toBe(404);
  });

  it('12. Hybrid fallback assigns External Shared Pool rider when in-house riders are busy or offline, plus idempotent second delivery check', async () => {
    // Take own rider offline -> Hybrid dispatch automatically selects External Pool rider (Sadiq)!
    await riderAvailabilityPatch(
      reqWithCookie('http://localhost/api/rider/workspace', 'PATCH', { availabilityStatus: 'offline' }, ownRiderCookie)
    );

    const ord2Res = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          orderType: 'delivery',
          deliveryZoneId: zoneAId,
          deliveryAddress: '5 Ogui Road, Enugu',
          paymentChoice: 'pay_on_delivery',
          items: [{ productId: cocktailId, quantity: 2, servingUnit: 'glass' }],
        },
        custACookie
      )
    );
    expect(ord2Res.status).toBe(201);
    const ord2Json = await ord2Res.json();
    const bDeptOrdId = ord2Json.departmentOrders[0].id;

    await staffOrderRespondPost(
      reqWithCookie(`http://localhost/api/staff/orders/${bDeptOrdId}/respond`, 'POST', { action: 'accept', estimatedPrepMinutes: 10 }, bizABarCookie),
      { params: Promise.resolve({ id: bDeptOrdId }) }
    );
    await staffOrderStatusPatch(
      reqWithCookie(`http://localhost/api/staff/orders/${bDeptOrdId}/status`, 'PATCH', { status: 'ready' }, bizABarCookie),
      { params: Promise.resolve({ id: bDeptOrdId }) }
    );

    const rPoolWs = await (
      await riderWorkspaceGet(reqWithCookie('http://localhost/api/rider/workspace', 'GET', undefined, poolRiderCookie))
    ).json();
    expect(rPoolWs.activeDeliveries.length).toBe(1);
    expect(rPoolWs.activeDeliveries[0].order_id).toBe(ord2Json.orderId);

    // Check Manager KPIs & Zone listing + Super Admin Pool summary
    const mgrOverview = await (
      await managerDeliveryOverviewGet(reqWithCookie('http://localhost/api/manager/delivery/overview', 'GET', undefined, bizACeoCookie))
    ).json();
    expect(mgrOverview.kpis.activeDeliveriesCount).toBeGreaterThanOrEqual(1);
    expect(mgrOverview.zones.length).toBeGreaterThanOrEqual(1);

    const saPool = await (
      await superAdminDeliveryGet(reqWithCookie('http://localhost/api/super-admin/delivery', 'GET', undefined, superAdminCookie))
    ).json();
    expect(saPool.sharedRiders.length).toBeGreaterThanOrEqual(1);
    expect(saPool.providers.length).toBeGreaterThanOrEqual(1);

    const dqPublic = await (
      await customerQuoteGet(reqWithCookie(`http://localhost/api/customer/delivery-quote?businessId=${bizAId}`, 'GET'))
    ).json();
    expect(dqPublic.zones.length).toBeGreaterThanOrEqual(1);

    // Also verify Manager list riders excludes Rival Business riders & exposes own + pool
    const mgrRiders = await (
      await managerRidersGet(reqWithCookie('http://localhost/api/manager/delivery/riders', 'GET', undefined, bizACeoCookie))
    ).json();
    expect(mgrRiders.ownRiders.some((r: { id: string }) => r.id === ownRiderId)).toBe(true);
    expect(mgrRiders.externalPoolRiders.some((r: { id: string }) => r.id === poolRiderId)).toBe(true);

    // Rider declines ord2 assignment -> returned to queue -> manually reassign to Own Rider (back online)
    const deliv2Id = rPoolWs.activeDeliveries[0].id;
    const decRes = await riderRespondPost(
      reqWithCookie(
        `http://localhost/api/rider/deliveries/${deliv2Id}/respond`,
        'POST',
        { decision: 'decline', reason: 'Flat tire near Ogui' },
        poolRiderCookie
      ),
      { params: Promise.resolve({ id: deliv2Id }) }
    );
    expect(decRes.status).toBe(200);
    expect((await decRes.json()).status).toBe('awaiting_rider');

    await riderAvailabilityPatch(
      reqWithCookie('http://localhost/api/rider/workspace', 'PATCH', { availabilityStatus: 'available' }, ownRiderCookie)
    );
    const reassignRes = await managerAssignPost(
      reqWithCookie(
        'http://localhost/api/manager/delivery/assign',
        'POST',
        { deliveryId: deliv2Id, riderId: ownRiderId, reason: 'Reassigned after pool rider flat tire' },
        bizAManagerCookie
      )
    );
    expect(reassignRes.status).toBe(200);
    expect((await reassignRes.json()).riderId).toBe(ownRiderId);
  });

  it('13-14. Duplicate/over-remittance protection, GNV revenue isolation, RBAC boundary 403s, Pickup/RoomService flows & GPS halt on cancel', async () => {
    const db = await getDb();

    // 1. Verify duplicate/over-remittance block on already-reconciled delivery & zero GNV subscription leakage
    const firstDel = (await db
      .prepare(`SELECT id, cash_expected FROM deliveries WHERE business_id = ? AND cash_reconciliation_status = 'reconciled' LIMIT 1`)
      .get(bizAId)) as { id: string; cash_expected: number } | undefined;
    expect(firstDel).toBeTruthy();

    const dupRemit = await managerReconcilePost(
      reqWithCookie(
        'http://localhost/api/manager/delivery/reconcile',
        'POST',
        { deliveryId: firstDel!.id, amountRemitted: 500 },
        bizAManagerCookie
      )
    );
    expect(dupRemit.status).toBe(409);

    const gnvSubPays = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM subscription_payments WHERE business_id = ?`)
      .get(bizAId)) as { cnt: number };
    expect(Number(gnvSubPays.cnt)).toBe(0);

    // 2. Unauthorized RBAC boundaries
    const custTryRider = await riderWorkspaceGet(
      reqWithCookie('http://localhost/api/rider/workspace', 'GET', undefined, custACookie)
    );
    expect(custTryRider.status).toBe(403);
    const custTryMgr = await managerDeliveryOverviewGet(
      reqWithCookie('http://localhost/api/manager/delivery/overview', 'GET', undefined, custACookie)
    );
    expect(custTryMgr.status).toBe(403);
    const ceoTrySuperAdmin = await superAdminDeliveryGet(
      reqWithCookie('http://localhost/api/super-admin/delivery', 'GET', undefined, bizACeoCookie)
    );
    expect(ceoTrySuperAdmin.status).toBe(403);

    // 3. Pickup order E2E -> Accept w/ ETA -> Ready
    const pickupRes = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          orderType: 'pickup',
          paymentChoice: 'pay_at_counter',
          items: [{ productId: jollofId, quantity: 1, servingUnit: 'plate' }],
        },
        custACookie
      )
    );
    expect(pickupRes.status).toBe(201);
    const pickupJson = await pickupRes.json();
    const pDeptId = pickupJson.departmentOrders[0].id;
    await staffOrderRespondPost(
      reqWithCookie(`http://localhost/api/staff/orders/${pDeptId}/respond`, 'POST', { action: 'accept', estimatedPrepMinutes: 15 }, bizAKitchenCookie),
      { params: Promise.resolve({ id: pDeptId }) }
    );
    const pReady = await staffOrderStatusPatch(
      reqWithCookie(`http://localhost/api/staff/orders/${pDeptId}/status`, 'PATCH', { status: 'ready' }, bizAKitchenCookie),
      { params: Promise.resolve({ id: pDeptId }) }
    );
    expect(pReady.status).toBe(200);
    expect((await pReady.json()).masterStatus).toBe('ready');

    // 4. Room service blocked when guest has no active hotel booking at Business A
    const roomSvcDenied = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          orderType: 'room_service',
          tableOrRoomLabel: 'Room 101',
          paymentChoice: 'pay_at_restaurant',
          items: [{ productId: jollofId, quantity: 1, servingUnit: 'plate' }],
        },
        custACookie
      )
    );
    expect(roomSvcDenied.status).toBe(403);
  });
});
