import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-smart-menu-qr-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { POST as createEmployeeRoute } from '@/app/api/manager/employees/route';
import { POST as createBranchRoute } from '@/app/api/manager/branches/route';
import { GET as managerMenuGet, POST as managerMenuPost } from '@/app/api/manager/menu/route';
import { POST as managerProductsPost, GET as managerProductsGet } from '@/app/api/manager/products/route';
import { PATCH as managerSettingsPatch } from '@/app/api/manager/settings/route';
import { GET as staffMenuGet, POST as staffMenuPost } from '@/app/api/staff/menu/route';
import { PATCH as staffOrderStatusPatch } from '@/app/api/staff/orders/[id]/status/route';
import { GET as superAdminCatGet, POST as superAdminCatPost } from '@/app/api/super-admin/catalogue/route';
import { GET as publicBizGet } from '@/app/api/public/businesses/[slug]/route';
import { GET as publicQrGet } from '@/app/api/public/qr/[token]/route';
import { POST as publicQrOrderPost } from '@/app/api/public/qr/order/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { evaluateMenuForBusiness, runMenuPublishingSweep } from '@/lib/menu/scheduler';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) h.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('HOSPITALITY OS — Smart Menu, Global Catalogue, 7-Day Scheduler, QR Domain & White-Label Suite', () => {
  let superAdminCookie = '';

  let bizAId = '';
  let bizASlug = '';
  let bizABranch1 = '';
  let bizABranch2 = '';
  let bizAKitchenDept = '';
  let bizABarDept = '';
  let bizACookie = '';
  let bizAMgrCookie = '';
  let bizAKitchenCookie = '';
  let bizATableQrToken = '';

  let bizBId = '';
  let bizBSlug = '';
  let bizBKitchenDept = '';
  let bizBCookie = '';
  let bizBMgrCookie = '';
  let bizBTableQrToken = '';

  let catalogueIds: string[] = [];
  let riceIngredientId = '';
  let jollofProductId = '';
  let ofadaProductId = '';
  let bangaProductId = '';
  let breakfastProductId = '';
  let drinkProductId = '';
  let customProductId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Register Business A (Lagos Multi-Department Hotel)
    const regA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Zuma Lagoon Resort',
        category: 'Hotels',
        email: 'ceo@zumalagoon.test',
        phone: '+2348091112222',
        address: '10 Marina Road',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'Chief Zuma',
        ownerEmail: 'ceo@zumalagoon.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        branchCount: 2,
      })
    );
    expect(regA.status).toBe(201);
    const jsonA = await regA.json();
    bizAId = jsonA.business.id;
    bizASlug = jsonA.business.slug;
    bizABranch1 = jsonA.business.primaryBranchId;

    // Auto-verify CEO A email & activate Enterprise subscription via Super Admin so multi-branch & menu tests run cleanly
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@zumalagoon.test'`).run();
    const activateA = await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${bizAId}`, 'PATCH', {
        action: 'activate',
        planCode: 'enterprise',
        extendDays: 365,
        reason: 'Smart menu test suite activation',
      }, superAdminCookie),
      { params: Promise.resolve({ id: bizAId }) }
    );
    expect(activateA.status).toBe(200);

    const loginA = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@zumalagoon.test',
        password: 'Password123!',
      })
    );
    expect(loginA.status).toBe(200);
    bizACookie = loginA.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const deptsA = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ? AND branch_id = ?`)
      .all(bizAId, bizABranch1)) as Array<{ id: string; type: string }>;
    bizAKitchenDept = deptsA.find((d) => d.type === 'kitchen')!.id;
    bizABarDept = deptsA.find((d) => d.type === 'bar')!.id;

    // Add Branch 2 for Business A
    const br2Res = await createBranchRoute(
      makeJsonReq('http://localhost/api/manager/branches', 'POST', {
        name: 'Abuja Annex',
        code: 'ABJ',
        address: 'Plot 5 Maitama',
        city: 'Abuja',
        state: 'FCT',
        country: 'Nigeria',
      }, bizACookie)
    );
    expect(br2Res.status).toBe(201);
    bizABranch2 = (await br2Res.json()).id;

    // Create Kitchen staff user for live sold-out & kitchen queue tests
    const kStaffRes = await createEmployeeRoute(
      makeJsonReq('http://localhost/api/manager/employees', 'POST', {
        fullName: 'Chef Amaka',
        email: 'chef.amaka@zumalagoon.test',
        phone: '+2348091112299',
        password: 'Password123!',
        role: 'kitchen',
        branchId: bizABranch1,
        departmentId: bizAKitchenDept,
      }, bizACookie)
    );
    expect(kStaffRes.status).toBe(201);

    const kLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'chef.amaka@zumalagoon.test',
        password: 'Password123!',
      })
    );
    expect(kLogin.status).toBe(200);
    const kChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        kLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    expect(kChg.status).toBe(200);
    bizAKitchenCookie = kChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create Business A General Manager for operational menu & product writes
    const mgrARes = await createEmployeeRoute(
      makeJsonReq('http://localhost/api/manager/employees', 'POST', {
        fullName: 'Adaeze GM',
        email: 'gm@zumalagoon.test',
        phone: '+2348091112200',
        password: 'Password123!',
        role: 'manager',
        branchId: bizABranch1,
      }, bizACookie)
    );
    expect(mgrARes.status).toBe(201);
    const mgrALogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'gm@zumalagoon.test',
        password: 'Password123!',
      })
    );
    const mgrAChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        mgrALogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    bizAMgrCookie = mgrAChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create a QR Table on Business A
    const tblResA = await managerProductsPost(
      makeJsonReq('http://localhost/api/manager/products', 'POST', {
        kind: 'table',
        branchId: bizABranch1,
        tableNumber: 'VIP-01',
        zone: 'Poolside',
        capacity: 6,
      }, bizAMgrCookie)
    );
    expect(tblResA.status).toBe(201);
    bizATableQrToken = (await tblResA.json()).qrToken;

    // Register Business B (Independent Tenant for isolation & custom domain QR verification)
    const regB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Velvet Bistro Enugu',
        category: 'Restaurants',
        email: 'ceo@velvetbistro.test',
        phone: '+2348093334444',
        address: '22 Independence Layout',
        city: 'Enugu',
        state: 'Enugu',
        country: 'Nigeria',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'Ada Velvet',
        ownerEmail: 'ceo@velvetbistro.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regB.status).toBe(201);
    const jsonB = await regB.json();
    bizBId = jsonB.business.id;
    bizBSlug = jsonB.business.slug;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@velvetbistro.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${bizBId}`, 'PATCH', {
        action: 'activate',
        planCode: 'professional',
        extendDays: 365,
        reason: 'Isolation test activation',
      }, superAdminCookie),
      { params: Promise.resolve({ id: bizBId }) }
    );
    const loginB = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@velvetbistro.test',
        password: 'Password123!',
      })
    );
    bizBCookie = loginB.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    const deptsB = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ?`)
      .all(bizBId)) as Array<{ id: string; type: string }>;
    bizBKitchenDept = deptsB.find((d) => d.type === 'kitchen')!.id;

    const mgrBRes = await createEmployeeRoute(
      makeJsonReq('http://localhost/api/manager/employees', 'POST', {
        fullName: 'Ngozi Velvet GM',
        email: 'gm@velvetbistro.test',
        phone: '+2348093334400',
        password: 'Password123!',
        role: 'manager',
        branchId: jsonB.business.primaryBranchId,
      }, bizBCookie)
    );
    expect(mgrBRes.status).toBe(201);
    const mgrBLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'gm@velvetbistro.test',
        password: 'Password123!',
      })
    );
    const mgrBChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        mgrBLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    bizBMgrCookie = mgrBChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const tblResB = await managerProductsPost(
      makeJsonReq('http://localhost/api/manager/products', 'POST', {
        kind: 'table',
        branchId: jsonB.business.primaryBranchId,
        tableNumber: 'B-10',
        zone: 'Terrace',
        capacity: 4,
      }, bizBMgrCookie)
    );
    bizBTableQrToken = (await tblResB.json()).qrToken;
  });

  afterAll(async () => {
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.rmSync(TEST_DB_PATH, { force: true });
    }
  });

  it('1. Global Catalogue Search (Nigerian, African, Intercontinental, Drinks) + 30-Meal Business Adoption', async () => {
    const searchNigerian = await managerMenuGet(
      makeJsonReq('http://localhost/api/manager/menu?mode=catalogue&superCategory=nigerian_foods', 'GET', undefined, bizACookie)
    );
    expect(searchNigerian.status).toBe(200);
    const nJson = await searchNigerian.json();
    expect(nJson.catalogue.length).toBeGreaterThanOrEqual(40);

    const searchAll = await managerMenuGet(
      makeJsonReq('http://localhost/api/manager/menu?mode=catalogue', 'GET', undefined, bizACookie)
    );
    const allCat = (await searchAll.json()).catalogue as Array<{ id: string; name: string; departmentType: string }>;
    expect(allCat.length).toBeGreaterThanOrEqual(150);

    // Search by ingredient / meat / preparation
    const searchCatfish = await managerMenuGet(
      makeJsonReq('http://localhost/api/manager/menu?mode=catalogue&meatFish=Catfish&preparation=Grilled', 'GET', undefined, bizACookie)
    );
    const catfishJson = await searchCatfish.json();
    expect(catfishJson.catalogue.length).toBeGreaterThanOrEqual(1);

    // Adopt 30 kitchen meals + 2 bar drinks into Business A privately
    const kitchenSelection = allCat.filter((c) => c.departmentType === 'kitchen').slice(0, 30);
    catalogueIds = kitchenSelection.map((c) => c.id);

    const adoptKitchenRes = await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', {
        action: 'adopt_catalogue',
        branchId: bizABranch1,
        departmentId: bizAKitchenDept,
        selections: kitchenSelection.map((c, idx) => ({
          catalogueId: c.id,
          sellingPrice: 4000 + idx * 100,
          isMenuScheduled: true,
          openingQty: 50,
        })),
      }, bizAMgrCookie)
    );
    expect(adoptKitchenRes.status).toBe(201);
    const adoptKJson = await adoptKitchenRes.json();
    expect(adoptKJson.addedCount).toBe(30);

    jollofProductId = adoptKJson.productIds[0];
    ofadaProductId = adoptKJson.productIds[1];
    bangaProductId = adoptKJson.productIds[2];
    breakfastProductId = adoptKJson.productIds[3];

    // Also adopt 2 drinks into Bar
    const drinksSelection = allCat.filter((c) => c.departmentType === 'bar').slice(0, 2);
    const adoptBarRes = await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', {
        action: 'adopt_catalogue',
        branchId: bizABranch1,
        departmentId: bizABarDept,
        selections: drinksSelection.map((c) => ({
          catalogueId: c.id,
          sellingPrice: 1200,
          isMenuScheduled: false,
          openingQty: 40,
        })),
      }, bizAMgrCookie)
    );
    expect(adoptBarRes.status).toBe(201);
    drinkProductId = (await adoptBarRes.json()).productIds[0];
  });

  it('2. Global Catalogue Isolation & Super Admin Control', async () => {
    // Tenant manager must NEVER access or mutate Super Admin Global Catalogue
    const forbiddenGet = await superAdminCatGet(
      makeJsonReq('http://localhost/api/super-admin/catalogue', 'GET', undefined, bizACookie)
    );
    expect(forbiddenGet.status).toBe(403);

    const forbiddenPost = await superAdminCatPost(
      makeJsonReq('http://localhost/api/super-admin/catalogue', 'POST', { name: 'Hacked Meal' }, bizACookie)
    );
    expect(forbiddenPost.status).toBe(403);

    // Super Admin CAN add a new global meal & configure Central QR Domain
    const adminAdd = await superAdminCatPost(
      makeJsonReq('http://localhost/api/super-admin/catalogue', 'POST', {
        name: 'Ofada Special Deluxe',
        superCategory: 'nigerian_foods',
        subCategory: 'Rice Dishes',
        countryOfOrigin: 'Nigeria',
        departmentType: 'kitchen',
        ingredients: ['Ofada Rice', 'Locust Beans', 'Palm Oil'],
      }, superAdminCookie)
    );
    expect(adminAdd.status).toBe(201);
  });

  it('3. 7-Day Weekly Menu Scheduler, Automatic Day Switch (Mon vs Tue) & Server-Side Publishing Sweep', async () => {
    // Assign Jollof Rice & Ofada Rice to Monday (day 1, all_day); Banga Soup to Tuesday (day 2, all_day)
    // Assign Breakfast meal to Monday breakfast (07:00-11:00)
    await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', {
        action: 'assign_schedule',
        branchId: bizABranch1,
        productId: jollofProductId,
        daysOfWeek: [1, 3, 5],
        mealPeriodKey: 'all_day',
      }, bizAMgrCookie)
    );
    await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', {
        action: 'assign_schedule',
        branchId: bizABranch1,
        productId: ofadaProductId,
        daysOfWeek: [1],
        mealPeriodKey: 'all_day',
      }, bizAMgrCookie)
    );
    await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', {
        action: 'assign_schedule',
        branchId: bizABranch1,
        productId: bangaProductId,
        daysOfWeek: [2],
        mealPeriodKey: 'all_day',
      }, bizAMgrCookie)
    );
    await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', {
        action: 'assign_schedule',
        branchId: bizABranch1,
        productId: breakfastProductId,
        daysOfWeek: [1],
        mealPeriodKey: 'breakfast',
      }, bizAMgrCookie)
    );

    const db = await getDb();
    // 2026-12-21 is a Monday! 08:30 UTC = 09:30 WAT (Africa/Lagos, inside breakfast 07:00-11:00)
    const mondayMorning = new Date('2026-12-21T08:30:00Z');
    const evalMonMorning = await evaluateMenuForBusiness(db, {
      businessId: bizAId,
      branchId: bizABranch1,
      referenceDate: mondayMorning,
      includeUnavailable: true,
    });
    expect(evalMonMorning.localClock.weekdayName).toBe('Monday');
    expect(evalMonMorning.allEvaluatedItems.find((i) => i.id === ofadaProductId)?.availabilityStatus).toBe('AVAILABLE_TODAY');
    expect(evalMonMorning.allEvaluatedItems.find((i) => i.id === bangaProductId)?.availabilityStatus).toBe('NOT_AVAILABLE_TODAY');
    expect(evalMonMorning.allEvaluatedItems.find((i) => i.id === breakfastProductId)?.availabilityStatus).toBe('AVAILABLE_TODAY');

    // Monday 05:00 WAT (04:00 UTC) -> Breakfast item is COMING_SOON!
    const evalMonEarly = await evaluateMenuForBusiness(db, {
      businessId: bizAId,
      branchId: bizABranch1,
      referenceDate: new Date('2026-12-21T04:00:00Z'),
      includeUnavailable: true,
    });
    expect(evalMonEarly.allEvaluatedItems.find((i) => i.id === breakfastProductId)?.availabilityStatus).toBe('COMING_SOON');

    // Monday 15:00 WAT (14:00 UTC) -> Breakfast window ended -> NOT_AVAILABLE_TODAY
    const evalMonAfternoon = await evaluateMenuForBusiness(db, {
      businessId: bizAId,
      branchId: bizABranch1,
      referenceDate: new Date('2026-12-21T14:00:00Z'),
      includeUnavailable: true,
    });
    expect(evalMonAfternoon.allEvaluatedItems.find((i) => i.id === breakfastProductId)?.availabilityStatus).toBe('NOT_AVAILABLE_TODAY');

    // 2026-12-22 is a Tuesday -> Banga flips AVAILABLE_TODAY, Ofada flips NOT_AVAILABLE_TODAY (zero manager action!)
    const tuesdayNoon = new Date('2026-12-22T11:00:00Z');
    const evalTue = await evaluateMenuForBusiness(db, {
      businessId: bizAId,
      branchId: bizABranch1,
      referenceDate: tuesdayNoon,
      includeUnavailable: true,
    });
    expect(evalTue.localClock.weekdayName).toBe('Tuesday');
    expect(evalTue.allEvaluatedItems.find((i) => i.id === bangaProductId)?.availabilityStatus).toBe('AVAILABLE_TODAY');
    expect(evalTue.allEvaluatedItems.find((i) => i.id === ofadaProductId)?.availabilityStatus).toBe('NOT_AVAILABLE_TODAY');

    // Background automated menu publishing sweep creates publish logs automatically
    const sweepRes = await runMenuPublishingSweep(db, mondayMorning);
    expect(sweepRes.published).toBeGreaterThanOrEqual(1);
    const logRow = (await db
      .prepare(`SELECT published_items_count FROM menu_publish_logs WHERE business_id = ? AND branch_id = ? AND local_date = '2026-12-21'`)
      .get(bizAId, bizABranch1)) as { published_items_count: number } | undefined;
    expect(logRow?.published_items_count).toBeGreaterThanOrEqual(3);
  });

  it('4. Copy Day Schedule & Duplicate Weekly Schedule to Branch 2', async () => {
    const copyDayRes = await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', {
        action: 'copy_day_schedule',
        branchId: bizABranch1,
        sourceDay: 1,
        targetDays: [4],
      }, bizAMgrCookie)
    );
    expect(copyDayRes.status).toBe(200);
    expect((await copyDayRes.json()).copied).toBeGreaterThanOrEqual(2);

    const copyWeekRes = await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', {
        action: 'copy_week_to_branch',
        sourceBranchId: bizABranch1,
        targetBranchId: bizABranch2,
      }, bizAMgrCookie)
    );
    expect(copyWeekRes.status).toBe(200);
    expect((await copyWeekRes.json()).copied).toBeGreaterThanOrEqual(4);
  });

  it('5. Special Holiday Override (Christmas) Preserves Underlying Regular Weekly Schedule', async () => {
    // 2026-12-25 is a Friday. Jollof is scheduled on Friday normally.
    // Create a Special Christmas Override replacing regular menu with only bangaProductId @ ₦9,900
    const ovRes = await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', {
        action: 'create_special_override',
        branchId: bizABranch1,
        overrideDate: '2026-12-25',
        title: 'Christmas Royal Feast',
        occasionType: 'holiday',
        replaceRegularMenu: true,
        items: [{ productId: bangaProductId, specialPrice: 9900, mealPeriodKey: 'all_day' }],
      }, bizAMgrCookie)
    );
    expect(ovRes.status).toBe(201);

    const db = await getDb();
    const xmasEval = await evaluateMenuForBusiness(db, {
      businessId: bizAId,
      branchId: bizABranch1,
      referenceDate: new Date('2026-12-25T12:00:00Z'),
      includeUnavailable: true,
    });
    expect(xmasEval.activeOverride?.title).toBe('Christmas Royal Feast');
    const bangaXmas = xmasEval.allEvaluatedItems.find((i) => i.id === bangaProductId);
    expect(bangaXmas?.availabilityStatus).toBe('AVAILABLE_TODAY');
    expect(bangaXmas?.selling_price).toBe(9900);
    expect(xmasEval.allEvaluatedItems.find((i) => i.id === jollofProductId)?.availabilityStatus).toBe('NOT_AVAILABLE_TODAY');

    // Following Friday 2027-01-01 resumes regular Friday weekly schedule seamlessly!
    const nextFridayEval = await evaluateMenuForBusiness(db, {
      businessId: bizAId,
      branchId: bizABranch1,
      referenceDate: new Date('2027-01-01T12:00:00Z'),
      includeUnavailable: true,
    });
    expect(nextFridayEval.allEvaluatedItems.find((i) => i.id === jollofProductId)?.availabilityStatus).toBe('AVAILABLE_TODAY');

    // Clean up test holiday override so live-clock tests (#6, #7) are deterministic on 2026-12-25
    await db
      .prepare(`UPDATE special_menu_overrides SET is_active = 0 WHERE business_id = ? AND override_date = '2026-12-25'`)
      .run(bizAId);
  });

  it('6. Kitchen Staff Live Sold-Out Override vs Scheduled Availability + Instant Restore', async () => {
    const db = await getDb();
    const todayDay = (await evaluateMenuForBusiness(db, { businessId: bizAId, branchId: bizABranch1 })).localClock.dayOfWeek;
    // Schedule jollofProductId for TODAY's actual dayOfWeek so live endpoints see it AVAILABLE_TODAY
    await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', {
        action: 'assign_schedule',
        branchId: bizABranch1,
        productId: jollofProductId,
        daysOfWeek: [todayDay],
        mealPeriodKey: 'all_day',
      }, bizAMgrCookie)
    );

    // Ensure bangaProductId is NOT scheduled for today (unless today === 2, in which case use ofada on non-Mon)
    const unscheduledId = todayDay === 2 ? ofadaProductId : bangaProductId;

    // 1. Kitchen marks Jollof as SOLD OUT via /api/staff/menu
    const markOutRes = await staffMenuPost(
      makeJsonReq('http://localhost/api/staff/menu', 'POST', {
        productId: jollofProductId,
        available: false,
        reason: 'Pot finished during lunch rush',
      }, bizAKitchenCookie)
    );
    expect(markOutRes.status).toBe(200);

    const staffMenuCheck = await staffMenuGet(
      makeJsonReq(`http://localhost/api/staff/menu?departmentId=${bizAKitchenDept}`, 'GET', undefined, bizAKitchenCookie)
    );
    const staffJson = await staffMenuCheck.json();
    const jollofStaff = staffJson.items.find((i: { id: string }) => i.id === jollofProductId);
    expect(jollofStaff.availabilityStatus).toBe('SOLD_OUT');
    expect(jollofStaff.availability_updated_by).toBe('Chef Amaka');

    // Public API reflects SOLD OUT vs NOT AVAILABLE TODAY cleanly AND QR order rejects BOTH!
    const pubBiz = await publicBizGet(
      makeJsonReq(`http://localhost/api/public/businesses/${bizASlug}?branchId=${bizABranch1}`, 'GET'),
      { params: Promise.resolve({ slug: bizASlug }) }
    );
    const pubJson = await pubBiz.json();
    expect(pubJson.menuItems.find((i: { id: string }) => i.id === jollofProductId)?.availabilityStatus).toBe('SOLD_OUT');
    expect(pubJson.menuItems.find((i: { id: string }) => i.id === unscheduledId)?.availabilityStatus).toBe('NOT_AVAILABLE_TODAY');

    const tryOrderSoldOut = await publicQrOrderPost(
      makeJsonReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: bizATableQrToken,
        guestName: 'Test Guest',
        items: [{ productId: jollofProductId, quantity: 1 }],
      })
    );
    expect(tryOrderSoldOut.status).toBe(409);
    expect((await tryOrderSoldOut.json()).error).toMatch(/sold out/i);

    const tryOrderUnscheduled = await publicQrOrderPost(
      makeJsonReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: bizATableQrToken,
        guestName: 'Test Guest',
        items: [{ productId: unscheduledId, quantity: 1 }],
      })
    );
    expect(tryOrderUnscheduled.status).toBe(409);
    expect((await tryOrderUnscheduled.json()).error).toMatch(/not available today/i);

    // 2. Kitchen restores Jollof as AVAILABLE
    const markBackRes = await staffMenuPost(
      makeJsonReq('http://localhost/api/staff/menu', 'POST', {
        productId: jollofProductId,
        available: true,
        reason: 'Fresh batch ready',
      }, bizAKitchenCookie)
    );
    expect(markBackRes.status).toBe(200);

    const pubBizAfter = await publicBizGet(
      makeJsonReq(`http://localhost/api/public/businesses/${bizASlug}?branchId=${bizABranch1}`, 'GET'),
      { params: Promise.resolve({ slug: bizASlug }) }
    );
    expect((await pubBizAfter.json()).menuItems.find((i: { id: string }) => i.id === jollofProductId)?.availabilityStatus).toBe('AVAILABLE_TODAY');
  });

  it('7. Custom Private Meal + Tenant Isolation + Single-Time Recipe Deduction Policy at Preparing Stage', async () => {
    // 1. Create custom private ingredient ("Chef Secret Rice") and custom meal ("Zuma Suya Platter") on Business A
    const ingRes = await managerProductsPost(
      makeJsonReq('http://localhost/api/manager/products', 'POST', {
        kind: 'product',
        departmentId: bizAKitchenDept,
        name: 'Chef Secret Basmati',
        productType: 'ingredient',
        unit: 'kg',
        openingQty: 20,
        purchasePrice: 2000,
        sellingPrice: 0,
      }, bizAMgrCookie)
    );
    expect(ingRes.status).toBe(201);
    riceIngredientId = (await ingRes.json()).id;

    const customRes = await managerProductsPost(
      makeJsonReq('http://localhost/api/manager/products', 'POST', {
        kind: 'product',
        departmentId: bizAKitchenDept,
        name: 'Zuma Secret Suya Platter',
        description: 'House signature wood-fired suya',
        productType: 'prepared_food',
        unit: 'plate',
        openingQty: 30,
        sellingPrice: 6500,
        countryOfOrigin: 'Nigeria',
        meatFishType: 'Beef',
        preparationMethod: 'Wood-Fired',
        isMenuScheduled: false,
      }, bizAMgrCookie)
    );
    expect(customRes.status).toBe(201);
    customProductId = (await customRes.json()).id;

    // Link recipe: 1 Zuma Secret Suya Platter uses 0.5 kg Chef Secret Basmati
    const db = await getDb();
    await db.prepare(`UPDATE products SET is_recipe_item = 1 WHERE id = ?`).run(customProductId);
    await db
      .prepare(
        `INSERT INTO recipes (id, business_id, product_id, ingredient_product_id, quantity_required, unit)
         VALUES (?, ?, ?, ?, 0.5, 'kg')`
      )
      .run(newId('rcp'), bizAId, customProductId, riceIngredientId);

    // Confirm Business B cannot see Business A's custom meal or schedule
    const bizBMenu = await managerMenuGet(makeJsonReq('http://localhost/api/manager/menu', 'GET', undefined, bizBCookie));
    const bizBItems = (await bizBMenu.json()).evaluatedMenu as Array<{ id: string; name: string }>;
    expect(bizBItems.some((i) => i.id === customProductId || i.name === 'Zuma Secret Suya Platter')).toBe(false);

    // Set Business A inventory deduction trigger stage = 'preparing'
    const settingsRes = await managerSettingsPatch(
      makeJsonReq('http://localhost/api/manager/settings', 'PATCH', {
        inventoryDeductionStage: 'preparing',
      }, bizACookie)
    );
    expect(settingsRes.status).toBe(200);

    // Customer submits mixed Food + Drink QR order (2 x Zuma Secret Suya Platter + 1 x Drink)
    const qrOrderRes = await publicQrOrderPost(
      makeJsonReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: bizATableQrToken,
        guestName: 'Mrs. Okafor',
        items: [
          { productId: customProductId, quantity: 2 },
          { productId: drinkProductId, quantity: 1 },
        ],
      })
    );
    expect(qrOrderRes.status).toBe(201);
    const orderJson = await qrOrderRes.json();
    expect(orderJson.departmentOrders.length).toBe(2); // Kitchen + Bar routed cleanly!

    // Check ingredient stock BEFORE 'preparing' -> must STILL be 20.0 kg!
    const ingBefore = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(riceIngredientId)) as { current_qty: number };
    expect(ingBefore.current_qty).toBe(20);

    const kitchenDeptOrder = orderJson.departmentOrders.find((d: { departmentType: string }) => d.departmentType === 'kitchen');
    // Move accepted -> still NOT deducted (policy = 'preparing')
    const acceptRes = await staffOrderStatusPatch(
      makeJsonReq(`http://localhost/api/staff/orders/${kitchenDeptOrder.id}/status`, 'PATCH', { status: 'accepted' }, bizAKitchenCookie),
      { params: Promise.resolve({ id: kitchenDeptOrder.id }) }
    );
    expect(acceptRes.status).toBe(200);
    const ingAccepted = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(riceIngredientId)) as { current_qty: number };
    expect(ingAccepted.current_qty).toBe(20);

    // Move preparing -> DEDUCTS 2 * 0.5 = 1.0 kg -> 19.0 kg!
    const prepRes = await staffOrderStatusPatch(
      makeJsonReq(`http://localhost/api/staff/orders/${kitchenDeptOrder.id}/status`, 'PATCH', { status: 'preparing' }, bizAKitchenCookie),
      { params: Promise.resolve({ id: kitchenDeptOrder.id }) }
    );
    expect(prepRes.status).toBe(200);
    const ingPrep = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(riceIngredientId)) as { current_qty: number };
    expect(ingPrep.current_qty).toBe(19);

    // Advance ready -> served -> completed -> MUST NEVER double-deduct! Stays 19.0 kg!
    for (const nextSt of ['ready', 'served', 'completed']) {
      const r = await staffOrderStatusPatch(
        makeJsonReq(`http://localhost/api/staff/orders/${kitchenDeptOrder.id}/status`, 'PATCH', { status: nextSt }, bizAKitchenCookie),
        { params: Promise.resolve({ id: kitchenDeptOrder.id }) }
      );
      expect(r.status).toBe(200);
    }
    const ingFinal = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(riceIngredientId)) as { current_qty: number };
    expect(ingFinal.current_qty).toBe(19);
  });

  it('8. Central HOSPITALITY OS QR Domain + Custom White-Label Domain Storefront Isolation', async () => {
    // 1. Super Admin sets Central Platform QR Domain
    const domRes = await superAdminCatPost(
      makeJsonReq('http://localhost/api/super-admin/catalogue', 'POST', {
        action: 'update_central_domain',
        centralQrDomain: 'https://qr.hospitalityos.test',
      }, superAdminCookie)
    );
    expect(domRes.status).toBe(200);

    // 2. Business A customizes white-label colors & disables Powered By footer
    await managerSettingsPatch(
      makeJsonReq('http://localhost/api/manager/settings', 'PATCH', {
        brandPrimaryColor: '#7c3aed',
        brandAccentColor: '#f59e0b',
        showPoweredByFooter: false,
        socialLinks: { instagram: '@zumalagoon', whatsapp: '+2348091112222' },
      }, bizACookie)
    );

    // 3. Business B sets an independent custom domain
    await managerSettingsPatch(
      makeJsonReq('http://localhost/api/manager/settings', 'PATCH', {
        customDomain: 'menu.velvetbistro.test',
        brandPrimaryColor: '#e11d48',
        showPoweredByFooter: true,
      }, bizBCookie)
    );

    // Verify Business A QR resolves to Central QR Domain & Business B QR resolves to its Custom Domain
    const qrA = await publicQrGet(
      makeJsonReq(`http://localhost/api/public/qr/${bizATableQrToken}`, 'GET'),
      { params: Promise.resolve({ token: bizATableQrToken }) }
    );
    const qrAJson = await qrA.json();
    expect(qrAJson.businessSlug).toBe(bizASlug);
    expect(qrAJson.brandPrimaryColor).toBe('#7c3aed');
    expect(qrAJson.qrScanUrl).toBe(`https://qr.hospitalityos.test/q/${bizATableQrToken}`);

    const qrB = await publicQrGet(
      makeJsonReq(`http://localhost/api/public/qr/${bizBTableQrToken}`, 'GET'),
      { params: Promise.resolve({ token: bizBTableQrToken }) }
    );
    const qrBJson = await qrB.json();
    expect(qrBJson.businessSlug).toBe(bizBSlug);
    expect(qrBJson.qrScanUrl).toBe(`https://menu.velvetbistro.test/q/${bizBTableQrToken}`);

    // Verify Manager QR endpoint returns domain config cleanly
    const prodMgrA = await managerProductsGet(
      makeJsonReq('http://localhost/api/manager/products', 'GET', undefined, bizACookie)
    );
    expect((await prodMgrA.json()).qrDomain.centralQrDomain).toBe('https://qr.hospitalityos.test');

    // Verify White-Label public storefront reflects custom brand settings
    const pubA = await publicBizGet(
      makeJsonReq(`http://localhost/api/public/businesses/${bizASlug}`, 'GET'),
      { params: Promise.resolve({ slug: bizASlug }) }
    );
    const pubAJson = await pubA.json();
    expect(pubAJson.business.brandPrimaryColor).toBe('#7c3aed');
    expect(pubAJson.business.showPoweredByFooter).toBe(false);
    expect(pubAJson.business.socialLinks.instagram).toBe('@zumalagoon');
  });
});
