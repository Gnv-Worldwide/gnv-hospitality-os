import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NextRequest } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-os-customer-portal-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'customer-ordering-portal-test-secret';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as registerCustomerRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as managerProductsPost, GET as managerProductsGet } from '@/app/api/manager/products/route';
import { GET as publicBusinessesGet } from '@/app/api/public/businesses/route';
import { GET as publicBusinessSlugGet } from '@/app/api/public/businesses/[slug]/route';
import { GET as customerMarketplaceGet } from '@/app/api/customer/marketplace/route';
import { GET as customerOrdersGet, POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { GET as customerBookingsGet, POST as customerBookingsPost } from '@/app/api/customer/bookings/route';
import { GET as customerProfileGet } from '@/app/api/customer/profile/route';
import { POST as customerPaymentsVerifyPost } from '@/app/api/customer/payments/verify/route';
import { GET as notificationsGet } from '@/app/api/notifications/route';
import { GET as staffWorkspaceGet } from '@/app/api/staff/workspace/route';
import { PATCH as staffOrderStatusPatch } from '@/app/api/staff/orders/[id]/status/route';
import { GET as accountantDashboardGet } from '@/app/api/accountant/dashboard/route';

function reqWithCookie(url: string, method: string, body?: unknown, cookie?: string): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('Customer Portal Online Ordering, Cart, Checkout & Booking (19 Scenarios)', () => {
  let restaurantId = '';
  let restaurantSlug = '';
  let restaurantBranchId = '';
  let hotelId = '';
  let hotelSlug = '';
  let hotelBranchId = '';
  let room201Id = '';

  let restKitchenDeptId = '';
  let restBarDeptId = '';
  let tableT1Id = '';
  let riceCategoryId = '';
  let softCategoryId = '';
  let riceStockId = '';
  let jollofMealId = '';
  let chapmanDrinkId = '';

  let restCeoCookie = '';
  let kitchenCookie = '';
  let barCookie = '';
  let accountantCookie = '';
  let customerCookie = '';

  let placedOrderId = '';
  let placedOrderRef = '';
  let placedGatewayRef = '';
  let kitchenDeptOrderId = '';
  let barDeptOrderId = '';

  beforeAll(async () => {
    const db = await getDb();

    // 1. Register a Restaurant (with Kitchen, Bar, Tables, Categories, Products, Delivery enabled)
    const restRes = await registerBusinessRoute(
      reqWithCookie('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Emerald Spice Bistro',
        category: 'Restaurants',
        description: 'Authentic rice dishes, grills, soups & chilled drinks',
        address: '45 Glover Road, Ikoyi',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        phone: '+2348011112222',
        businessEmail: 'orders@emeraldspice.test',
        operatingHours: '10:00 AM - 11:00 PM',
        currency: 'NGN',
        taxRate: 7.5,
        serviceChargeRate: 5,
        ownerName: 'Chef Kemi',
        ownerEmail: 'ceo@emerald.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(restRes.status).toBe(201);
    const restJson = await restRes.json();
    restaurantId = restJson.business.id;
    restaurantSlug = restJson.business.slug;
    restaurantBranchId = restJson.business.primaryBranchId;

    const ceoLogin = await loginRoute(
      reqWithCookie('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@emerald.test',
        password: 'Password123!',
      })
    );
    restCeoCookie = ceoLogin.cookies.get(SESSION_COOKIE_NAME)!.value;

    const depts = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ?`)
      .all(restaurantId)) as Array<{ id: string; type: string }>;
    restKitchenDeptId = depts.find((d) => d.type === 'kitchen')!.id;
    restBarDeptId = depts.find((d) => d.type === 'bar')!.id;

    const pwMgr = hashPassword('ManagerPass123!');
    const mgrUid = newId('usr');
    await db
      .prepare(`INSERT INTO users (id, email, phone, password_hash, full_name, portal_type) VALUES (?, 'gm@emerald.test', '+2348020000001', ?, 'General Manager', 'staff')`)
      .run(mgrUid, pwMgr);
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json) VALUES (?, ?, ?, ?, NULL, 'manager', 'STF-GM1', ?)`
      )
      .run(newId('emp'), mgrUid, restaurantId, restaurantBranchId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager));
    const restManagerCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'gm@emerald.test', password: 'ManagerPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;

    // Create Table T1 via Manager Products API
    const tblRes = await managerProductsPost(
      reqWithCookie(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'table', branchId: restaurantBranchId, tableNumber: 'T1', zone: 'Main Dining', capacity: 4 },
        restManagerCookie
      )
    );
    expect(tblRes.status).toBe(201);
    tableT1Id = (await tblRes.json()).id;

    // Create custom menu categories: "Rice dishes" & "Soft drinks"
    const cat1Res = await managerProductsPost(
      reqWithCookie(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'product_category', departmentId: restKitchenDeptId, name: 'Rice dishes' },
        restManagerCookie
      )
    );
    expect(cat1Res.status).toBe(201);
    riceCategoryId = (await cat1Res.json()).id;

    const cat2Res = await managerProductsPost(
      reqWithCookie(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'product_category', departmentId: restBarDeptId, name: 'Soft drinks' },
        restManagerCookie
      )
    );
    expect(cat2Res.status).toBe(201);
    softCategoryId = (await cat2Res.json()).id;

    // Create Kitchen ingredient (Rice 20kg), Kitchen recipe meal (Smoky Jollof Plate @ ₦8,000 -> deducts 0.5kg rice), & Bar Drink (Chapman @ ₦3,000)
    riceStockId = (
      await (
        await managerProductsPost(
          reqWithCookie(
            'http://localhost/api/manager/products',
            'POST',
            {
              kind: 'product',
              departmentId: restKitchenDeptId,
              name: 'Jasmine Rice Stock',
              productType: 'ingredient',
              unit: 'kg',
              purchasePrice: 2000,
              sellingPrice: 0,
              openingQty: 20,
              isAvailable: false,
            },
            restManagerCookie
          )
        )
      ).json()
    ).id;

    jollofMealId = (
      await (
        await managerProductsPost(
          reqWithCookie(
            'http://localhost/api/manager/products',
            'POST',
            {
              kind: 'product',
              departmentId: restKitchenDeptId,
              categoryId: riceCategoryId,
              name: 'Firewood Jollof & Plaintain',
              description: 'Smoky firewood party jollof rice with chicken & dodo',
              imageUrl: '/images/food-rice.svg',
              productType: 'prepared_food',
              unit: 'plate',
              purchasePrice: 1000,
              sellingPrice: 8000,
              openingQty: 50,
              isPopular: true,
              specialOfferLabel: 'House Favorite',
              isAvailable: true,
            },
            restManagerCookie
          )
        )
      ).json()
    ).id;

    await managerProductsPost(
      reqWithCookie(
        'http://localhost/api/manager/products',
        'POST',
        {
          kind: 'recipe',
          productId: jollofMealId,
          ingredients: [{ ingredientProductId: riceStockId, quantityRequired: 500, unit: 'g' }],
        },
        restManagerCookie
      )
    );

    chapmanDrinkId = (
      await (
        await managerProductsPost(
          reqWithCookie(
            'http://localhost/api/manager/products',
            'POST',
            {
              kind: 'product',
              departmentId: restBarDeptId,
              categoryId: softCategoryId,
              name: 'Signature Emerald Chapman',
              description: 'Chilled citrus bitters sparkling cooler',
              imageUrl: '/images/drink-cocktail.svg',
              productType: 'beverage',
              unit: 'glass',
              purchasePrice: 700,
              sellingPrice: 3000,
              openingQty: 40,
              isPopular: true,
              isAvailable: true,
            },
            restManagerCookie
          )
        )
      ).json()
    ).id;

    // Create Kitchen, Bar & Accountant staff for Emerald Spice Bistro
    const pwHash = hashPassword('StaffPass123!');
    const staffSeed: Array<[string, string, string, string | null, string]> = [
      ['kit@emerald.test', 'Chef Bode', 'kitchen', restKitchenDeptId, 'STF-K1'],
      ['bar@emerald.test', 'Uche Bar', 'bar', restBarDeptId, 'STF-B1'],
      ['acc@emerald.test', 'Sade Accountant', 'accountant', null, 'STF-A1'],
    ];
    for (const [email, fullName, role, deptId, code] of staffSeed) {
      const uid = newId('usr');
      await db
        .prepare(`INSERT INTO users (id, email, phone, password_hash, full_name, portal_type) VALUES (?, ?, '+2348020000000', ?, ?, 'staff')`)
        .run(uid, email, pwHash, fullName);
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(newId('emp'), uid, restaurantId, restaurantBranchId, deptId, role, code, JSON.stringify(ROLE_DEFAULT_PERMISSIONS[role as keyof typeof ROLE_DEFAULT_PERMISSIONS]));
    }

    kitchenCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'kit@emerald.test', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;
    barCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'bar@emerald.test', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;
    accountantCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'acc@emerald.test', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)!.value;

    // 2. Register a Hotel for Scenario 18 (Room Booking + Verified Charge to Room)
    const hotelRes = await registerBusinessRoute(
      reqWithCookie('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Royal Horizon Hotel',
        category: 'Hotels',
        description: 'Suites & executive waterfront rooms',
        address: '10 Marina Road',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        phone: '+2348033334444',
        businessEmail: 'stay@royalhorizon.test',
        operatingHours: '24/7',
        currency: 'NGN',
        taxRate: 7.5,
        serviceChargeRate: 5,
        ownerName: 'Hotel Owner',
        ownerEmail: 'ceo@royalhorizon.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const hotelJson = await hotelRes.json();
    hotelId = hotelJson.business.id;
    hotelSlug = hotelJson.business.slug;
    hotelBranchId = hotelJson.business.primaryBranchId;

    const rCatId = newId('rcat');
    room201Id = newId('rm');
    await db
      .prepare(
        `INSERT INTO room_categories (id, business_id, branch_id, name, base_price, max_occupancy, amenities_json) VALUES (?, ?, ?, 'Executive King', 60000, 2, '["Wi-Fi","Breakfast"]')`
      )
      .run(rCatId, hotelId, hotelBranchId);
    await db
      .prepare(
        `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, description, images_json, status)
         VALUES (?, ?, ?, ?, '201', 60000, 'Ocean balcony room', '["/images/room-suite.svg"]', 'available')`
      )
      .run(room201Id, hotelId, hotelBranchId, rCatId);
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1-5. Customer signs up, logs in, searches restaurant, opens storefront & inspects menu categories', async () => {
    // 1. Sign up
    const regRes = await registerCustomerRoute(
      reqWithCookie('http://localhost/api/auth/register', 'POST', {
        fullName: 'Toluwanimi Bello',
        email: 'tolu.bello@customer.test',
        phone: '+2348055551234',
        password: 'CustomerPass123!',
      })
    );
    expect(regRes.status).toBe(201);

    // 2. Log in
    const loginRes = await loginRoute(
      reqWithCookie('http://localhost/api/auth/login', 'POST', {
        email: 'tolu.bello@customer.test',
        password: 'CustomerPass123!',
      })
    );
    expect(loginRes.status).toBe(200);
    const loginJson = await loginRes.json();
    expect(loginJson.user.portalType).toBe('customer');
    customerCookie = loginRes.cookies.get(SESSION_COOKIE_NAME)!.value;

    // 3. Search for registered restaurant
    const dirRes = await publicBusinessesGet(
      new NextRequest('http://localhost/api/public/businesses?q=Emerald&category=Restaurants')
    );
    expect(dirRes.status).toBe(200);
    const dirJson = await dirRes.json();
    expect(dirJson.businesses.some((b: { slug: string }) => b.slug === restaurantSlug)).toBe(true);

    // Verify Marketplace feed returns popular foods, drinks, featured hotels & restaurants
    const mktRes = await customerMarketplaceGet(new NextRequest('http://localhost/api/customer/marketplace'));
    expect(mktRes.status).toBe(200);
    const mktJson = await mktRes.json();
    expect(mktJson.featuredRestaurants.some((b: { id: string }) => b.id === restaurantId)).toBe(true);
    expect(mktJson.featuredHotels.some((b: { id: string }) => b.id === hotelId)).toBe(true);
    expect(mktJson.allFoods.some((f: { id: string }) => f.id === jollofMealId)).toBe(true);
    expect(mktJson.allDrinks.some((d: { id: string }) => d.id === chapmanDrinkId)).toBe(true);

    // 4-5. Open restaurant public ordering page & view categories
    const bizRes = await publicBusinessSlugGet(
      new NextRequest(`http://localhost/api/public/businesses/${restaurantSlug}`),
      { params: Promise.resolve({ slug: restaurantSlug }) }
    );
    expect(bizRes.status).toBe(200);
    const bizJson = await bizRes.json();
    expect(bizJson.productCategories.map((c: { name: string }) => c.name)).toContain('Rice dishes');
    expect(bizJson.productCategories.map((c: { name: string }) => c.name)).toContain('Soft drinks');
    expect(bizJson.tables.length).toBe(1);
    const prodMgrCheck = await managerProductsGet(
      reqWithCookie('http://localhost/api/manager/products', 'GET', undefined, restCeoCookie)
    );
    expect((await prodMgrCheck.json()).productCategories.length).toBeGreaterThanOrEqual(2);

    const mismatchedOrder = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        { businessId: hotelId, branchId: restaurantBranchId, items: [] },
        customerCookie
      )
    );
    expect(mismatchedOrder.status).toBe(400);
  });

  it('6-14. Mixed Food + Drinks Dine-In Table Checkout, Online Payment Verification, Departmental Split, Accountant Sync & Stock Deduction', async () => {
    const db = await getDb();
    const riceBefore = ((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(riceStockId)) as { current_qty: number }).current_qty;
    const drinkBefore = ((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(chapmanDrinkId)) as { current_qty: number }).current_qty;

    // 6-10. Submit mixed Dine-In order at Table T1 via Paystack Online (2x Jollof @ 8k + 2x Chapman @ 3k = 22,000 + 7.5% + 5% = 24,750)
    const orderRes = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: restaurantId,
          branchId: restaurantBranchId,
          orderType: 'dine_in',
          tableId: tableT1Id,
          tableOrRoomLabel: 'Table T1',
          specialInstructions: 'Less pepper on one plate',
          paymentChoice: 'online_paystack',
          items: [
            { productId: jollofMealId, quantity: 2, servingUnit: 'plate' },
            { productId: chapmanDrinkId, quantity: 2, servingUnit: 'glass' },
          ],
        },
        customerCookie
      )
    );
    expect(orderRes.status).toBe(201);
    const ordJson = await orderRes.json();
    placedOrderId = ordJson.orderId;
    placedOrderRef = ordJson.orderRef;
    placedGatewayRef = ordJson.paymentGateway.reference;

    expect(ordJson.totalAmount).toBe(24750);
    // CRITICAL: Online payment must NOT be marked paid prior to provider verification!
    expect(ordJson.paymentStatus).toBe('unpaid');
    expect(ordJson.requiresPaymentVerification).toBe(true);
    expect(ordJson.departmentOrders.length).toBe(2);

    // 11. Kitchen sees ONLY its food department order
    const kitWs = await (
      await staffWorkspaceGet(reqWithCookie('http://localhost/api/staff/workspace', 'GET', undefined, kitchenCookie))
    ).json();
    const kitOrd = kitWs.departmentOrders.find((o: { order_id: string }) => o.order_id === placedOrderId);
    expect(kitOrd).toBeTruthy();
    expect(kitOrd.items.length).toBe(1);
    expect(kitOrd.items[0].product_name).toBe('Firewood Jollof & Plaintain');
    kitchenDeptOrderId = kitOrd.id;

    // 12. Bar sees ONLY its drink department order
    const barWs = await (
      await staffWorkspaceGet(reqWithCookie('http://localhost/api/staff/workspace', 'GET', undefined, barCookie))
    ).json();
    const barOrd = barWs.departmentOrders.find((o: { order_id: string }) => o.order_id === placedOrderId);
    expect(barOrd).toBeTruthy();
    expect(barOrd.items.length).toBe(1);
    expect(barOrd.items[0].product_name).toBe('Signature Emerald Chapman');
    barDeptOrderId = barOrd.id;

    // 14. Inventory deductions occurred atomically once (2 * 500g = 1kg rice; 2 glasses drink)
    const riceAfter = ((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(riceStockId)) as { current_qty: number }).current_qty;
    const drinkAfter = ((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(chapmanDrinkId)) as { current_qty: number }).current_qty;
    expect(riceAfter).toBe(riceBefore - 1);
    expect(drinkAfter).toBe(drinkBefore - 2);

    // 13a. Accountant immediately sees the unpaid charges on Central Dashboard
    const accUnpaid = await (
      await accountantDashboardGet(reqWithCookie('http://localhost/api/accountant/dashboard', 'GET', undefined, accountantCookie))
    ).json();
    expect(accUnpaid.kpis.totalUnpaidTransactions).toBeGreaterThanOrEqual(2);
    expect(accUnpaid.kpis.totalReceivedToday).toBe(0);

    // Verify Paystack payment confirmation -> only NOW marks order PAID!
    const verifyWithoutSandboxConfirm = await customerPaymentsVerifyPost(
      reqWithCookie(
        'http://localhost/api/customer/payments/verify',
        'POST',
        { orderId: placedOrderId, provider: 'paystack', gatewayRef: placedGatewayRef, confirmSandbox: false },
        customerCookie
      )
    );
    expect(verifyWithoutSandboxConfirm.status).toBe(402);

    const verifyOk = await customerPaymentsVerifyPost(
      reqWithCookie(
        'http://localhost/api/customer/payments/verify',
        'POST',
        { orderId: placedOrderId, provider: 'paystack', gatewayRef: placedGatewayRef, confirmSandbox: true },
        customerCookie
      )
    );
    expect(verifyOk.status).toBe(200);
    const vJson = await verifyOk.json();
    expect(vJson.verified).toBe(true);
    expect(vJson.receiptNumber).toMatch(/^RCP-/);

    // 13b. Accountant now sees the verified payment settled in live totals!
    const accPaid = await (
      await accountantDashboardGet(reqWithCookie('http://localhost/api/accountant/dashboard', 'GET', undefined, accountantCookie))
    ).json();
    expect(accPaid.kpis.totalReceivedToday).toBe(24750);
  });

  it('15-17 & 19. Tracks Kitchen & Bar status to Completed, notifies customer, displays in My Orders & enables 1-click Reorder', async () => {
    // 15. Advance both Kitchen and Bar to 'completed'
    for (const status of ['accepted', 'preparing', 'ready', 'served', 'completed']) {
      await staffOrderStatusPatch(
        reqWithCookie(`http://localhost/api/staff/orders/${kitchenDeptOrderId}/status`, 'PATCH', { status }, kitchenCookie),
        { params: Promise.resolve({ id: kitchenDeptOrderId }) }
      );
      await staffOrderStatusPatch(
        reqWithCookie(`http://localhost/api/staff/orders/${barDeptOrderId}/status`, 'PATCH', { status }, barCookie),
        { params: Promise.resolve({ id: barDeptOrderId }) }
      );
    }

    // 16. Verify notifications sent to Customer (received, status updates, payment confirmed)
    const notifRes = await notificationsGet(reqWithCookie('http://localhost/api/notifications', 'GET', undefined, customerCookie));
    const notifJson = await notifRes.json();
    expect(notifJson.notifications.some((n: { title: string }) => n.title.includes(placedOrderRef))).toBe(true);
    expect(notifJson.notifications.some((n: { message: string }) => n.message.includes('COMPLETED'))).toBe(true);

    // 17. View in My Orders
    const myOrdersRes = await customerOrdersGet(reqWithCookie('http://localhost/api/customer/orders', 'GET', undefined, customerCookie));
    const myOrders = (await myOrdersRes.json()).orders;
    const found = myOrders.find((o: { id: string }) => o.id === placedOrderId);
    expect(found).toBeTruthy();
    expect(found.status).toBe('completed');
    expect(found.payment_status).toBe('paid');
    expect(found.items.every((i: { product_id: string }) => Boolean(i.product_id))).toBe(true);

    // 19. Returning customer places a Delivery Reorder (1500 delivery fee) & retrieves saved address + transaction history
    const reorderRes = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: restaurantId,
          branchId: restaurantBranchId,
          orderType: 'delivery',
          deliveryAddress: '22 Bourdillon Road, Ikoyi',
          deliveryInstructions: 'Call gate security',
          paymentChoice: 'pay_at_counter',
          items: found.items.map((it: { product_id: string; quantity: number; serving_unit: string }) => ({
            productId: it.product_id,
            quantity: it.quantity,
            servingUnit: it.serving_unit,
          })),
        },
        customerCookie
      )
    );
    expect(reorderRes.status).toBe(201);
    const reorderJson = await reorderRes.json();
    expect(reorderJson.deliveryFee).toBe(1500);
    expect(reorderJson.totalAmount).toBe(24750 + 1500);

    const profJson = await (
      await customerProfileGet(reqWithCookie('http://localhost/api/customer/profile', 'GET', undefined, customerCookie))
    ).json();
    expect(profJson.addresses.some((a: { delivery_address: string }) => a.delivery_address.includes('Bourdillon'))).toBe(true);
    expect(profJson.transactions.length).toBeGreaterThanOrEqual(1);
  });

  it('18. Customer books Hotel Room online, prevents double booking, & Charge-to-Room verifies active stay', async () => {
    const mismatchedBooking = await customerBookingsPost(
      reqWithCookie(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: restaurantId,
          branchId: hotelBranchId,
          roomId: room201Id,
        },
        customerCookie
      )
    );
    expect(mismatchedBooking.status).toBe(400);

    // 18a. Book Room 201 for Dec 28 - Dec 30 (2 nights @ 60k + 7.5% + 5% = 135,000)
    const bookRes = await customerBookingsPost(
      reqWithCookie(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: hotelId,
          branchId: hotelBranchId,
          roomId: room201Id,
          checkInDate: '2026-12-28',
          checkOutDate: '2026-12-30',
          guestName: 'Chidi Customer',
          guestPhone: '+2348055551234',
          paymentMethod: 'paystack',
        },
        customerCookie
      )
    );
    expect(bookRes.status).toBe(201);
    const bookJson = await bookRes.json();
    expect(bookJson.totalAmount).toBe(135000);
    expect(bookJson.requiresPaymentVerification).toBe(true);

    // Double booking same room/dates is rejected (409)
    const doubleRes = await customerBookingsPost(
      reqWithCookie(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: hotelId,
          branchId: hotelBranchId,
          roomId: room201Id,
          checkInDate: '2026-12-29',
          checkOutDate: '2026-12-31',
          guestName: 'Chidi Customer',
          guestPhone: '+2348055551234',
          paymentMethod: 'cash',
        },
        customerCookie
      )
    );
    expect(doubleRes.status).toBe(409);

    // Verify room booking payment
    const verifyRoomPay = await customerPaymentsVerifyPost(
      reqWithCookie(
        'http://localhost/api/customer/payments/verify',
        'POST',
        {
          reservationId: bookJson.reservationId,
          provider: 'paystack',
          gatewayRef: bookJson.paymentGateway.reference,
          confirmSandbox: true,
        },
        customerCookie
      )
    );
    expect(verifyRoomPay.status).toBe(200);

    // Unbooked hotel charge-to-room at Restaurant fails room verification cleanly (403 ROOM_ACCOUNT_NOT_VERIFIED)
    const unverifiedRoomOrder = await customerOrdersPost(
      reqWithCookie(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: restaurantId,
          branchId: restaurantBranchId,
          orderType: 'room_service',
          tableOrRoomLabel: 'Room 999',
          paymentChoice: 'charge_to_room',
          items: [{ productId: jollofMealId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(unverifiedRoomOrder.status).toBe(403);

    const myBookings = await (
      await customerBookingsGet(reqWithCookie('http://localhost/api/customer/bookings', 'GET', undefined, customerCookie))
    ).json();
    expect(myBookings.bookings.length).toBe(1);
    expect(myBookings.bookings[0].balance_due).toBe(0);
  });
});
