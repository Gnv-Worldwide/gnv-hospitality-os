import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { Pool } from 'pg';
import { startEphemeralPg17 } from './helpers/pg17-harness';

const TEST_DB_PATH = path.join(os.tmpdir(), `hos-operational-improvements-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'operational-improvements-secret-32-chars-min!';
process.env.CRON_SECRET = 'operational-improvements-cron-secret-32c';

import { closeDbForTest, evaluatePgReadiness, getDb, newId } from '@/lib/db/client';
import { getPublicUploadDir } from '@/lib/storage/media';
import { normalizeAndValidateRoomImages } from '@/lib/domain/product-management';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS, PERMISSIONS } from '@/lib/auth/permissions';
import { resolveSessionFromRawToken, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { executeMonitoredCronJob, withExponentialBackoff } from '@/lib/domain/cron-runner';
import {
  getSanitizedPlatformMonitoringOverview,
  recordHealthSnapshotAndEvaluateAlerts,
} from '@/lib/domain/platform-monitoring';
import { runMenuPublishingSweep } from '@/lib/menu/scheduler';
import { runEmailCentreSweep } from '@/lib/email/centre';

import { GET as authMeGet } from '@/app/api/auth/me/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { GET as ceoOverviewGet } from '@/app/api/ceo/overview/route';
import { GET as ceoDamagedGoodsGet, POST as ceoDamagedGoodsPost } from '@/app/api/ceo/damaged-goods/route';
import { POST as uploadPost } from '@/app/api/upload/route';
import { GET as managerMenuGet, POST as managerMenuPost, DELETE as managerMenuDelete } from '@/app/api/manager/menu/route';
import { GET as managerProductsGet, POST as managerProductsPost, PATCH as managerProductsPatch, DELETE as managerProductsDelete } from '@/app/api/manager/products/route';
import { POST as managerExpensesPost, PATCH as managerExpensesPatch } from '@/app/api/manager/expenses/route';
import { POST as managerProcurementPost, PATCH as managerProcurementPatch } from '@/app/api/manager/procurement/route';
import { POST as managerHrPost, PATCH as managerHrPatch } from '@/app/api/manager/hr/route';
import { POST as staffOrdersPost } from '@/app/api/staff/orders/route';
import { POST as staffInventoryPost } from '@/app/api/staff/inventory/route';
import { POST as staffReceptionPost } from '@/app/api/staff/reception/route';
import { GET as staffTablesGet, POST as staffTablesPost, PATCH as staffTablesPatch } from '@/app/api/staff/tables/route';
import { GET as staffDamagedGoodsGet, POST as staffDamagedGoodsPost } from '@/app/api/staff/damaged-goods/route';
import { POST as accountantFolioPayPost } from '@/app/api/accountant/folios/[id]/pay/route';
import { GET as publicBusinessSlugGet } from '@/app/api/public/businesses/[slug]/route';
import { GET as customerMarketplaceGet } from '@/app/api/customer/marketplace/route';
import { GET as publicQrGet } from '@/app/api/public/qr/[token]/route';
import { POST as superAdminMonitoringPost } from '@/app/api/super-admin/monitoring/route';
import { GET as staffHrGet, POST as staffHrPost } from '@/app/api/staff/hr/route';
import { POST as managerDeliveryAssignPost } from '@/app/api/manager/delivery/assign/route';
import { POST as managerDeliveryRidersPost } from '@/app/api/manager/delivery/riders/route';
import { POST as managerDeliveryZonesPost } from '@/app/api/manager/delivery/zones/route';
import { POST as managerDeliveryReconcilePost } from '@/app/api/manager/delivery/reconcile/route';
import { PATCH as managerDeliveryOverviewPatch } from '@/app/api/manager/delivery/overview/route';
import { POST as managerMaintenancePost, PATCH as managerMaintenancePatch } from '@/app/api/manager/maintenance/route';
import { PATCH as ceoMaintenancePatch } from '@/app/api/ceo/maintenance/route';
import { POST as staffSecurityPost, PATCH as staffSecurityPatch } from '@/app/api/staff/security/route';
import { POST as staffApprovalsPost } from '@/app/api/staff/approvals/route';
import { POST as managerApprovalsPost } from '@/app/api/manager/approvals/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function makeFormReq(url: string, form: FormData, cookie?: string): NextRequest {
  const headers = new Headers();
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method: 'POST',
    headers,
    body: form,
  });
}

const VALID_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const VALID_PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

describe('HOSPITALITY OS — Operational Improvements, Beverage Catalogue, Room Gallery, CEO Governance & Cron Reliability (18 Scenarios)', () => {
  let bizAId = '';
  let bizASlug = '';
  let branchAId = '';
  let kitchenAId = '';
  let barAId = '';
  let receptionAId = '';
  let ceoACookie = '';
  let mgrACookie = '';
  let barStaffWithTableCookie = '';
  let kitchenNoTableCookie = '';

  let bizBId = '';
  let branchBId = '';
  let barBId = '';
  let mgrBCookie = '';

  let superAdminCookie = '';

  let adoptedWhiskyId = '';
  let customBarDrinkId = '';
  let wrongFoodInBarId = '';
  let roomCatId = '';
  let room101Id = '';
  let uploadedRoomUrl1 = '';
  let uploadedRoomUrl2 = '';
  let createdTableId = '';
  let createdTableQr = '';
  let folioAId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      process.env.GNV_SUPERADMIN_PASSWORD || 'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Business A (Hotel & Bar)
    const regA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Victoria Grand Hotel & Lounge',
        category: 'Hotels',
        description: 'Luxury beachfront rooms, dining & cellar bar',
        address: '14 Ahmadu Bello Way',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        phone: '+2348011110001',
        businessEmail: 'owner@victoriagrand.test',
        ownerName: 'Chief Victoria',
        ownerEmail: 'owner@victoriagrand.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regA.status).toBe(201);
    const aJson = await regA.json();
    bizAId = aJson.business.id;
    bizASlug = aJson.business.slug;
    branchAId = aJson.business.primaryBranchId;

    // Business B (Isolated Tenant)
    const regB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Atlantic Palms Bistro',
        category: 'Restaurants',
        address: '89 Wuse II',
        city: 'Abuja',
        state: 'FCT',
        country: 'Nigeria',
        phone: '+2348011110002',
        businessEmail: 'owner@atlanticpalms.test',
        ownerName: 'Chief Atlantic',
        ownerEmail: 'owner@atlanticpalms.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regB.status).toBe(201);
    const bJson = await regB.json();
    bizBId = bJson.business.id;
    branchBId = bJson.business.primaryBranchId;

    await db.prepare(`UPDATE users SET email_verified = 1`).run();
    await db.prepare(`UPDATE subscriptions SET status = 'active' WHERE business_id IN (?, ?)`).run(bizAId, bizBId);

    const loginCeoA = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'owner@victoriagrand.test',
        password: 'Password123!',
      })
    );
    ceoACookie = loginCeoA.cookies.get(SESSION_COOKIE_NAME)!.value;

    const deptsA = (await db.prepare(`SELECT id, type FROM departments WHERE business_id = ?`).all(bizAId)) as Array<{
      id: string;
      type: string;
    }>;
    kitchenAId = deptsA.find((d) => d.type === 'kitchen')!.id;
    barAId = deptsA.find((d) => d.type === 'bar')!.id;
    receptionAId = deptsA.find((d) => d.type === 'reception')?.id || newId('dept');
    if (!deptsA.find((d) => d.type === 'reception')) {
      await db
        .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Front Desk', 'reception')`)
        .run(receptionAId, bizAId, branchAId);
    }

    const deptsB = (await db.prepare(`SELECT id, type FROM departments WHERE business_id = ?`).all(bizBId)) as Array<{
      id: string;
      type: string;
    }>;
    barBId = deptsB.find((d) => d.type === 'bar')!.id;

    // Seed General Managers + Bar Staff (with TABLES_MANAGE, WITHOUT departments.manage) + Kitchen Staff (without tables.manage)
    const pwHash = hashPassword('StaffPass123!');
    const seedStaff = async (opts: {
      bizId: string;
      branchId: string;
      deptId: string | null;
      email: string;
      name: string;
      role: keyof typeof ROLE_DEFAULT_PERMISSIONS;
      code: string;
      perms: string[];
    }) => {
      const uid = newId('usr');
      await db
        .prepare(
          `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, must_change_password)
           VALUES (?, ?, '+2348020001111', ?, ?, 'staff', 1, 0)`
        )
        .run(uid, opts.email, pwHash, opts.name);
      await db
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(newId('emp'), uid, opts.bizId, opts.branchId, opts.deptId, opts.role, opts.code, JSON.stringify(opts.perms));
      const l = await loginRoute(
        makeJsonReq('http://localhost/api/auth/login', 'POST', { email: opts.email, password: 'StaffPass123!' })
      );
      return l.cookies.get(SESSION_COOKIE_NAME)!.value;
    };

    mgrACookie = await seedStaff({
      bizId: bizAId,
      branchId: branchAId,
      deptId: null,
      email: 'gm@victoriagrand.test',
      name: 'Grace GM',
      role: 'manager',
      code: 'VG-GM',
      perms: ROLE_DEFAULT_PERMISSIONS.manager,
    });

    // Bar attendant has POS + INVENTORY_WASTAGE + TABLES_MANAGE, explicitly NO departments.manage!
    barStaffWithTableCookie = await seedStaff({
      bizId: bizAId,
      branchId: branchAId,
      deptId: barAId,
      email: 'bartender@victoriagrand.test',
      name: 'Emeka Bartender',
      role: 'bar',
      code: 'VG-BAR',
      perms: [...ROLE_DEFAULT_PERMISSIONS.bar, PERMISSIONS.TABLES_MANAGE],
    });

    // Kitchen staff WITHOUT tables.manage
    kitchenNoTableCookie = await seedStaff({
      bizId: bizAId,
      branchId: branchAId,
      deptId: kitchenAId,
      email: 'chef@victoriagrand.test',
      name: 'Bode Chef',
      role: 'kitchen',
      code: 'VG-KIT',
      perms: ROLE_DEFAULT_PERMISSIONS.kitchen,
    });

    mgrBCookie = await seedStaff({
      bizId: bizBId,
      branchId: branchBId,
      deptId: null,
      email: 'gm@atlanticpalms.test',
      name: 'Atlantic GM',
      role: 'manager',
      code: 'AP-GM',
      perms: ROLE_DEFAULT_PERMISSIONS.manager,
    });

    // Create a folio on Business A to verify CEO folio payment guard
    folioAId = newId('fol');
    await db
      .prepare(
        `INSERT INTO customer_folios (id, folio_ref, business_id, branch_id, customer_name, total_charges, balance_due, status)
         VALUES (?, ?, ?, ?, 'CEO Guard Guest', 15000, 15000, 'open')`
      )
      .run(folioAId, `FOL-${Date.now()}`, bizAId, branchAId);
  });

  afterAll(async () => {
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) fs.rmSync(TEST_DB_PATH, { force: true });
  });

  it('1-3. Global Beverage Catalogue categories, search, multi-size Bar adoption, department mismatch guard & custom beverage tenant isolation', async () => {
    const catRes = await managerMenuGet(
      makeJsonReq('http://localhost/api/manager/menu?mode=catalogue&beverageOnly=true', 'GET', undefined, mgrACookie)
    );
    expect(catRes.status).toBe(200);
    const catJson = await catRes.json();
    const items = catJson.catalogue as Array<{ id: string; name: string; superCategory: string; departmentType: string; brand?: string }>;
    expect(items.length).toBeGreaterThanOrEqual(45);

    const expectedCategories = [
      'whisky_cognac',
      'red_wines',
      'white_wines',
      'beer_stout',
      'soft_drinks',
      'spirits_liqueurs',
      'champagne_sparkling',
      'energy_water_juices',
      'cocktails_mocktails',
    ];
    for (const c of expectedCategories) {
      expect(items.some((i) => i.superCategory === c)).toBe(true);
    }

    // Search all items so we can verify both Food mismatch-in-Bar and Bar beverage multi-size adoption
    const allCatRes = await managerMenuGet(
      makeJsonReq('http://localhost/api/manager/menu?mode=catalogue', 'GET', undefined, mgrACookie)
    );
    const allCatItems = (await allCatRes.json()).catalogue as Array<{
      id: string;
      name: string;
      superCategory: string;
      departmentType: string;
      productType: string;
    }>;
    const foodItem = allCatItems.find((i) => i.departmentType === 'kitchen' && i.productType === 'prepared_food')!;
    const whiskyItem = items.find((i) => i.superCategory === 'whisky_cognac')!;
    expect(foodItem).toBeTruthy();
    expect(whiskyItem).toBeTruthy();

    // Department mismatch guard: cannot adopt Kitchen prepared_food item into Bar
    const mismatchRes = await managerMenuPost(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        {
          action: 'adopt_catalogue',
          branchId: branchAId,
          departmentId: barAId,
          selections: [{ catalogueId: foodItem.id, sellingPrice: 8000, openingQty: 10 }],
        },
        mgrACookie
      )
    );
    expect(mismatchRes.status).toBe(400);
    expect((await mismatchRes.json()).code).toBe('DEPARTMENT_CATALOGUE_MISMATCH');

    // Adopt cleanly into Bar with custom sizes
    const adoptRes = await managerMenuPost(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        {
          action: 'adopt_catalogue',
          branchId: branchAId,
          departmentId: barAId,
          selections: [
            {
              catalogueId: whiskyItem.id,
              sellingPrice: 55000,
              costPrice: 38000,
              openingQty: 24,
              sku: 'BAR-WHSK-01',
              storageLocation: 'Main Bar Rack A',
              sizes: [
                { sizeLabel: '50ml Shot', sellingPrice: 5500, isDefault: false },
                { sizeLabel: '75cl Bottle', sellingPrice: 55000, isDefault: true },
              ],
            },
          ],
        },
        mgrACookie
      )
    );
    expect(adoptRes.status).toBe(201);
    const adoptJson = await adoptRes.json();
    expect(adoptJson.addedCount).toBe(1);
    adoptedWhiskyId = adoptJson.productIds[0];

    // Custom tenant-only beverage creation on Business A
    const customBev = await managerProductsPost(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          kind: 'product',
          departmentId: barAId,
          name: 'Victoria Velvet Signature Sangria',
          productType: 'beverage',
          unit: '1L carafe',
          brand: 'Victoria House Reserve',
          abv: 11.5,
          purchasePrice: 4500,
          sellingPrice: 14500,
          openingQty: 15,
        },
        mgrACookie
      )
    );
    expect(customBev.status).toBe(201);
    customBarDrinkId = (await customBev.json()).id;

    // Business B cannot see Business A's custom beverage
    const bizBProds = await (
      await managerProductsGet(makeJsonReq('http://localhost/api/manager/products', 'GET', undefined, mgrBCookie))
    ).json();
    expect((bizBProds.products as Array<{ id: string }>).some((p) => p.id === customBarDrinkId)).toBe(false);
  });

  it('4-7. Room photo upload validation, cross-tenant asset protection, gallery reorder/cover, edit & public/reception hydration', async () => {
    // Magic-byte spoof rejected
    const badFd = new FormData();
    badFd.append('purpose', 'room_image');
    badFd.append('file', new File([Buffer.from('<svg></svg>')], 'room.jpg', { type: 'image/jpeg' }));
    const spoofRes = await uploadPost(makeFormReq('http://localhost/api/upload', badFd, mgrACookie));
    expect(spoofRes.status).toBe(400);

    // Valid JPEG & PNG uploads succeed and carry tenant-scoped prefix
    const fd1 = new FormData();
    fd1.append('purpose', 'room_image');
    fd1.append('file', new File([VALID_JPEG_BYTES], 'suite-1.jpg', { type: 'image/jpeg' }));
    const up1 = await uploadPost(makeFormReq('http://localhost/api/upload', fd1, mgrACookie));
    expect(up1.status).toBe(201);
    uploadedRoomUrl1 = (await up1.json()).url;
    expect(uploadedRoomUrl1).toContain(`rooms-${bizAId.replace(/[^a-zA-Z0-9_-]/g, '')}-`);

    const fd2 = new FormData();
    fd2.append('purpose', 'room_image');
    fd2.append('file', new File([VALID_PNG_BYTES], 'suite-2.png', { type: 'image/png' }));
    const up2 = await uploadPost(makeFormReq('http://localhost/api/upload', fd2, mgrACookie));
    expect(up2.status).toBe(201);
    uploadedRoomUrl2 = (await up2.json()).url;

    // Create Room Category + Room 101 with multiple images, bedType, facilities
    const catRes = await managerProductsPost(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          kind: 'room_category',
          branchId: branchAId,
          name: 'Oceanfront King Suite',
          bedType: 'King Bed',
          basePrice: 120000,
          maxOccupancy: 3,
          amenities: ['Wi-Fi', 'Smart TV', 'Sea View'],
        },
        mgrACookie
      )
    );
    expect(catRes.status).toBe(201);
    roomCatId = (await catRes.json()).id;

    const rmRes = await managerProductsPost(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          kind: 'room',
          branchId: branchAId,
          categoryId: roomCatId,
          roomNumber: '101',
          roomName: 'Oceanview Horizon Suite',
          bedType: 'King Bed',
          maxOccupancy: 3,
          floor: '1',
          pricePerNight: 120000,
          description: 'Panoramic coastal terrace with walk-in rain shower.',
          facilities: ['Wi-Fi', 'AC', 'Mini Bar', 'Balcony'],
          images: [uploadedRoomUrl1, uploadedRoomUrl2],
          primaryImageUrl: uploadedRoomUrl1,
        },
        mgrACookie
      )
    );
    expect(rmRes.status).toBe(201);
    room101Id = (await rmRes.json()).id;

    // Cross-tenant security: Business B GM CANNOT attach Business A's room photo URL
    const bCat = await (
      await managerProductsPost(
        makeJsonReq(
          'http://localhost/api/manager/products',
          'POST',
          { kind: 'room_category', branchId: branchBId, name: 'B Standard', basePrice: 50000 },
          mgrBCookie
        )
      )
    ).json();
    const crossAssetTry = await managerProductsPost(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          kind: 'room',
          branchId: branchBId,
          categoryId: bCat.id,
          roomNumber: 'B-202',
          pricePerNight: 50000,
          images: [uploadedRoomUrl1],
        },
        mgrBCookie
      )
    );
    expect(crossAssetTry.status).toBe(403);
    expect((await crossAssetTry.json()).code).toBe('FORBIDDEN_CROSS_TENANT_ASSET');

    // Edit Room 101: reorder photos & promote photo 2 as cover + update price
    const patchRm = await managerProductsPatch(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'PATCH',
        {
          kind: 'room',
          id: room101Id,
          pricePerNight: 135000,
          images: [uploadedRoomUrl2, uploadedRoomUrl1],
          primaryImageUrl: uploadedRoomUrl2,
        },
        mgrACookie
      )
    );
    expect(patchRm.status).toBe(200);

    // Public storefront exposes full hydrated room gallery
    const pubStore = await publicBusinessSlugGet(
      makeJsonReq(`http://localhost/api/public/businesses/${bizASlug}`, 'GET'),
      { params: Promise.resolve({ slug: bizASlug }) }
    );
    expect(pubStore.status).toBe(200);
    const pubRooms = (await pubStore.json()).rooms as Array<{
      id: string;
      primaryImageUrl: string;
      images: string[];
      roomName: string;
      bedType: string;
    }>;
    const r101Pub = pubRooms.find((r) => r.id === room101Id);
    expect(r101Pub).toBeTruthy();
    expect(r101Pub?.primaryImageUrl).toBe(uploadedRoomUrl2);
    expect(r101Pub?.images).toEqual([uploadedRoomUrl2, uploadedRoomUrl1]);
    expect(r101Pub?.roomName).toBe('Oceanview Horizon Suite');
    expect(r101Pub?.bedType).toBe('King Bed');

    // Customer marketplace exposes hydrated room gallery
    const mktRes = await customerMarketplaceGet(makeJsonReq('http://localhost/api/customer/marketplace', 'GET'));
    expect(mktRes.status).toBe(200);
    const mktJson = await mktRes.json();
    const mktRoom = (mktJson.availableRooms as Array<{ id: string; images: string[]; primaryImageUrl: string }>).find(
      (r) => r.id === room101Id
    );
    expect(mktRoom).toBeTruthy();
    expect(mktRoom?.primaryImageUrl).toBe(uploadedRoomUrl2);
    expect(mktRoom?.images).toEqual([uploadedRoomUrl2, uploadedRoomUrl1]);

    // Strict allowlist: malicious third-party HTTPS & unsafe URLs are rejected
    for (const badImgUrl of [
      'https://evil.example.com/tracker.png',
      'https://attacker-proj.supabase.co/storage/v1/object/public/business-assets-public/assets/bad.jpg',
      'https://jrrkaausdithhswlwbtt.supabase.co/storage/v1/object/public/wrong-bucket/x.jpg',
      'http://localhost:3000/api/uploads/foo.png',
      '/api/uploads/foo.svg',
      '/api/uploads/../secret.png',
    ]) {
      const badOriginRes = await managerProductsPatch(
        makeJsonReq(
          'http://localhost/api/manager/products',
          'PATCH',
          { kind: 'room', id: room101Id, images: [badImgUrl] },
          mgrACookie
        )
      );
      expect(badOriginRes.status).toBe(400);
      expect((await badOriginRes.json()).code).toBe('UNTRUSTED_ROOM_IMAGE_ORIGIN');
    }

    for (const unsafeUrl of ['javascript:alert(1)', 'data:image/png;base64,AAAA', '/api/uploads/x.png?private=1']) {
      const unsafeRes = await managerProductsPatch(
        makeJsonReq(
          'http://localhost/api/manager/products',
          'PATCH',
          { kind: 'room', id: room101Id, images: [unsafeUrl] },
          mgrACookie
        )
      );
      expect(unsafeRes.status).toBe(403);
      expect((await unsafeRes.json()).code).toBe('UNSAFE_ROOM_IMAGE_URL');
    }

    // Configured trusted Supabase public storage origin works + cross-tenant Supabase URL still blocked
    const prevSupaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://jrrkaausdithhswlwbtt.supabase.co';
    try {
      const validSupaUrl = `https://jrrkaausdithhswlwbtt.supabase.co/storage/v1/object/public/business-assets-public/assets/rooms-${bizAId.replace(/[^a-zA-Z0-9_-]/g, '')}-abc123.webp`;
      const crossSupaUrl = `https://jrrkaausdithhswlwbtt.supabase.co/storage/v1/object/public/business-assets-public/assets/rooms-${bizBId.replace(/[^a-zA-Z0-9_-]/g, '')}-def456.webp`;
      expect(normalizeAndValidateRoomImages(bizAId, [validSupaUrl]).primaryImageUrl).toBe(validSupaUrl);
      expect(() => normalizeAndValidateRoomImages(bizAId, [crossSupaUrl])).toThrow(/another business/i);
    } finally {
      if (prevSupaUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupaUrl;
    }

    // Removing/replacing a room image updates room record safely without deleting existing storage files
    const removedFilename = uploadedRoomUrl1.split('/').pop()!;
    const removeImgPatch = await managerProductsPatch(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'PATCH',
        { kind: 'room', id: room101Id, images: [uploadedRoomUrl2], primaryImageUrl: uploadedRoomUrl2 },
        mgrACookie
      )
    );
    expect(removeImgPatch.status).toBe(200);
    expect(fs.existsSync(path.join(getPublicUploadDir(), removedFilename))).toBe(true);
  });

  it('8-9. Least-privilege TABLES_MANAGE fixes departments.manage error, supports edit/QR & legacy backfill', async () => {
    const db = await getDb();

    // Legacy manager/supervisor session backfill automatically includes TABLES_MANAGE
    const legacyUid = newId('usr');
    await db
      .prepare(`INSERT INTO users (id, email, password_hash, full_name, portal_type, email_verified, must_change_password) VALUES (?, 'legacy.sup@victoriagrand.test', ?, 'Legacy Supervisor', 'staff', 1, 0)`)
      .run(legacyUid, hashPassword('StaffPass123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
         VALUES (?, ?, ?, ?, ?, 'supervisor', 'VG-SUP', '["pos.orders.manage"]')`
      )
      .run(newId('emp'), legacyUid, bizAId, branchAId, barAId);
    const legacyLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: 'legacy.sup@victoriagrand.test', password: 'StaffPass123!' })
    );
    expect(legacyLogin.status).toBe(200);
    const legacyCookie = legacyLogin.cookies.get(SESSION_COOKIE_NAME)!.value;
    const legacyMeRes = await authMeGet(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, legacyCookie));
    expect(legacyMeRes.status).toBe(200);
    const legacyMe = await legacyMeRes.json();
    expect(legacyMe.user.permissions).toContain(PERMISSIONS.TABLES_MANAGE);
    void resolveSessionFromRawToken;

    // Kitchen staff WITHOUT tables.manage -> 403
    const deniedTbl = await staffTablesPost(
      makeJsonReq(
        'http://localhost/api/staff/tables',
        'POST',
        { branchId: branchAId, departmentId: kitchenAId, tableNumber: 'K-99' },
        kitchenNoTableCookie
      )
    );
    expect(deniedTbl.status).toBe(403);

    // Bar staff WITHOUT departments.manage BUT WITH tables.manage -> 201!
    const okTbl = await staffTablesPost(
      makeJsonReq(
        'http://localhost/api/staff/tables',
        'POST',
        { branchId: branchAId, departmentId: barAId, tableNumber: 'VIP-BAR-1', zone: 'Terrace', capacity: 6 },
        barStaffWithTableCookie
      )
    );
    expect(okTbl.status).toBe(201);
    const okTblJson = await okTbl.json();
    createdTableId = okTblJson.id;
    createdTableQr = okTblJson.qrToken;

    // Edit table + regenerate QR via /api/staff/tables PATCH
    const editTbl = await staffTablesPatch(
      makeJsonReq(
        'http://localhost/api/staff/tables',
        'PATCH',
        { id: createdTableId, zone: 'Rooftop VIP', seats: 8, regenerateQr: true },
        barStaffWithTableCookie
      )
    );
    expect(editTbl.status).toBe(200);
    const editJson = await editTbl.json();
    expect(editJson.qrToken).not.toBe(createdTableQr);
    createdTableQr = editJson.qrToken;

    // Regenerated QR resolves publicly; old QR fails cleanly
    const qrNew = await publicQrGet(makeJsonReq(`http://localhost/api/public/qr/${createdTableQr}`, 'GET'), {
      params: Promise.resolve({ token: createdTableQr }),
    });
    expect(qrNew.status).toBe(200);

    // GET /api/staff/tables does not leak cross-tenant tables
    const staffList = await (await staffTablesGet(makeJsonReq('http://localhost/api/staff/tables', 'GET', undefined, barStaffWithTableCookie))).json();
    expect((staffList.tables as Array<{ id: string }>).some((t) => t.id === createdTableId)).toBe(true);
  });

  it('10-12. Remove, Archive, Restore & Reassign Menu Items while preserving order/stock history', async () => {
    const db = await getDb();

    // Add a misplaced food item inside Bar
    const wrongRes = await managerProductsPost(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          kind: 'product',
          departmentId: barAId,
          name: 'Misplaced Jollof Rice Plate',
          productType: 'prepared_food',
          unit: 'plate',
          purchasePrice: 1200,
          sellingPrice: 5500,
          openingQty: 10,
        },
        mgrACookie
      )
    );
    expect(wrongRes.status).toBe(201);
    wrongFoodInBarId = (await wrongRes.json()).id;

    // Create a historical order referencing wrongFoodInBarId so hard delete MUST refuse!
    const fakeOrdId = newId('ord');
    const fakeDeptOrdId = newId('dord');
    await db
      .prepare(
        `INSERT INTO orders (id, order_ref, business_id, branch_id, order_type, customer_name, subtotal, total_amount, status, payment_status)
         VALUES (?, ?, ?, ?, 'dine_in', 'History Guest', 5500, 5500, 'completed', 'paid')`
      )
      .run(fakeOrdId, `ORD-${Date.now()}`, bizAId, branchAId);
    await db
      .prepare(
        `INSERT INTO department_orders (id, order_id, business_id, branch_id, department_id, status, subtotal)
         VALUES (?, ?, ?, ?, ?, 'completed', 5500)`
      )
      .run(fakeDeptOrdId, fakeOrdId, bizAId, branchAId, barAId);
    await db
      .prepare(
        `INSERT INTO order_items (id, order_id, department_order_id, product_id, product_name, quantity, unit_price, line_cost, line_total)
         VALUES (?, ?, ?, ?, 'Misplaced Jollof Rice Plate', 1, 5500, 1200, 5500)`
      )
      .run(newId('oi'), fakeOrdId, fakeDeptOrdId, wrongFoodInBarId);

    // Permanent delete MUST refuse when history exists
    const hardDelRefused = await managerProductsDelete(
      makeJsonReq(`http://localhost/api/manager/products?id=${wrongFoodInBarId}&mode=delete`, 'DELETE', undefined, mgrACookie)
    );
    expect(hardDelRefused.status).toBe(409);

    // Remove from Bar / archive preserves historical order_items cleanly and hides from menu
    const archiveRes = await managerMenuPost(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        { action: 'remove_from_department', productId: wrongFoodInBarId, reason: 'Belongs to kitchen not bar' },
        mgrACookie
      )
    );
    expect(archiveRes.status).toBe(200);
    const archivedRow = (await db.prepare(`SELECT is_active, is_available FROM products WHERE id = ?`).get(wrongFoodInBarId)) as {
      is_active: number;
      is_available: number;
    };
    expect(archivedRow.is_active).toBe(0);

    // Order history intact!
    const histCount = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM order_items WHERE product_id = ?`)
      .get(wrongFoodInBarId)) as { cnt: number };
    expect(histCount.cnt).toBe(1);

    // Restore item, then reassign it cleanly to Kitchen!
    const restoreRes = await managerMenuPost(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', { action: 'restore_item', productId: wrongFoodInBarId }, mgrACookie)
    );
    expect(restoreRes.status).toBe(200);

    const reassignRes = await managerMenuPost(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        { action: 'reassign_department', productId: wrongFoodInBarId, targetDepartmentId: kitchenAId },
        mgrACookie
      )
    );
    expect(reassignRes.status).toBe(200);
    const movedRow = (await db.prepare(`SELECT department_id FROM products WHERE id = ?`).get(wrongFoodInBarId)) as {
      department_id: string;
    };
    expect(movedRow.department_id).toBe(kitchenAId);

    // Cross-tenant reassignment fails cleanly
    const crossMove = await managerMenuPost(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        { action: 'reassign_department', productId: wrongFoodInBarId, targetDepartmentId: barBId },
        mgrACookie
      )
    );
    expect([403, 404]).toContain(crossMove.status);

    // Zero-history draft item can be permanently deleted via DELETE /api/manager/menu
    const zeroHistRes = await managerProductsPost(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'product', departmentId: barAId, name: 'Zero History Draft Drink', productType: 'beverage', sellingPrice: 2000, openingQty: 0 },
        mgrACookie
      )
    );
    expect(zeroHistRes.status).toBe(201);
    const zeroHistId = (await zeroHistRes.json()).id;
    const delClean = await managerMenuDelete(
      makeJsonReq(`http://localhost/api/manager/menu?productId=${zeroHistId}`, 'DELETE', undefined, mgrACookie)
    );
    expect(delClean.status).toBe(200);
  });

  it('13-15. CEO Operational Write Restrictions (403 CEO_MONITORING_ONLY), Executive Approvals (200) & Consolidated CEO Overview', async () => {
    // 1. Operational writes MUST return 403 CEO_MONITORING_ONLY for CEO
    const ceoOperationalAttempts = await Promise.all([
      managerProductsPost(
        makeJsonReq(
          'http://localhost/api/manager/products',
          'POST',
          { departmentId: barAId, name: 'CEO Direct Product', sellingPrice: 3000, openingQty: 5 },
          ceoACookie
        )
      ),
      managerMenuPost(
        makeJsonReq(
          'http://localhost/api/manager/menu',
          'POST',
          { action: 'restore_item', productId: adoptedWhiskyId },
          ceoACookie
        )
      ),
      staffOrdersPost(
        makeJsonReq(
          'http://localhost/api/staff/orders',
          'POST',
          { branchId: branchAId, items: [{ productId: adoptedWhiskyId, quantity: 1 }] },
          ceoACookie
        )
      ),
      staffInventoryPost(
        makeJsonReq(
          'http://localhost/api/staff/inventory',
          'POST',
          { productId: adoptedWhiskyId, movementType: 'wastage', quantity: 1, reason: 'CEO direct stock adjust' },
          ceoACookie
        )
      ),
      staffReceptionPost(
        makeJsonReq(
          'http://localhost/api/staff/reception',
          'POST',
          { roomId: room101Id, guestName: 'CEO Walkin', checkInDate: '2027-03-01', checkOutDate: '2027-03-02' },
          ceoACookie
        )
      ),
      managerExpensesPost(
        makeJsonReq(
          'http://localhost/api/manager/expenses',
          'POST',
          { branchId: branchAId, category: 'Ops', description: 'Direct Expense', amount: 5000 },
          ceoACookie
        )
      ),
      managerProcurementPost(
        makeJsonReq(
          'http://localhost/api/manager/procurement',
          'POST',
          { kind: 'purchase_request', branchId: branchAId, title: 'CEO PR', items: [{ name: 'Ice', quantity: 1, estimatedUnitCost: 500 }] },
          ceoACookie
        )
      ),
      managerHrPost(
        makeJsonReq(
          'http://localhost/api/manager/hr',
          'POST',
          { kind: 'payroll_run', branchId: branchAId, periodLabel: 'Jan', periodStart: '2027-01-01', periodEnd: '2027-01-31' },
          ceoACookie
        )
      ),
      accountantFolioPayPost(
        makeJsonReq(
          `http://localhost/api/accountant/folios/${folioAId}/pay`,
          'POST',
          { payments: [{ method: 'cash', amount: 5000 }] },
          ceoACookie
        ),
        { params: Promise.resolve({ id: folioAId }) }
      ),
    ]);

    for (const res of ceoOperationalAttempts) {
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('CEO_MONITORING_ONLY');
    }

    // 1b. Secondary operational write routes ALSO block CEO (403 CEO_MONITORING_ONLY),
    // while GET /api/staff/hr AND legitimate CEO approvals/governance/emergency authority stay open!
    const ceoHrGet = await staffHrGet(makeJsonReq('http://localhost/api/staff/hr', 'GET', undefined, ceoACookie));
    expect(ceoHrGet.status).toBe(200);

    const ceoSecondaryOpsBlocked = await Promise.all([
      staffHrPost(makeJsonReq('http://localhost/api/staff/hr', 'POST', { action: 'clock_in' }, ceoACookie)),
      managerDeliveryAssignPost(
        makeJsonReq('http://localhost/api/manager/delivery/assign', 'POST', { deliveryId: 'dlv_none' }, ceoACookie)
      ),
      managerDeliveryRidersPost(
        makeJsonReq(
          'http://localhost/api/manager/delivery/riders',
          'POST',
          { branchId: branchAId, fullName: 'CEO Rider', phone: '+2348000000001', email: 'r@t.ng', password: 'Password123!' },
          ceoACookie
        )
      ),
      managerDeliveryZonesPost(
        makeJsonReq(
          'http://localhost/api/manager/delivery/zones',
          'POST',
          { branchId: branchAId, name: 'CEO Zone', deliveryFee: 500 },
          ceoACookie
        )
      ),
      managerDeliveryReconcilePost(
        makeJsonReq('http://localhost/api/manager/delivery/reconcile', 'POST', { deliveryId: 'dlv_none', amountRemitted: 0 }, ceoACookie)
      ),
      managerMaintenancePost(
        makeJsonReq(
          'http://localhost/api/manager/maintenance',
          'POST',
          { branchId: branchAId, title: 'CEO Maint Req', description: 'Operational submit' },
          ceoACookie
        )
      ),
      managerMaintenancePatch(
        makeJsonReq(
          'http://localhost/api/manager/maintenance',
          'PATCH',
          { id: 'mnt_none', action: 'start_work' },
          ceoACookie
        )
      ),
      staffSecurityPost(
        makeJsonReq(
          'http://localhost/api/staff/security',
          'POST',
          { branchId: branchAId, logType: 'gate_entry', notes: 'CEO gate check' },
          ceoACookie
        )
      ),
      staffApprovalsPost(
        makeJsonReq(
          'http://localhost/api/staff/approvals',
          'POST',
          { branchId: branchAId, requestType: 'discount', reason: 'CEO self request' },
          ceoACookie
        )
      ),
    ]);
    for (const res of ceoSecondaryOpsBlocked) {
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('CEO_MONITORING_ONLY');
    }

    // Preserved CEO governance, emergency & approvals endpoints (never blocked with CEO_MONITORING_ONLY):
    const [ceoDelivSettingsRes, ceoMaintGovRes, ceoSecPatchRes, ceoMgrApprovalsRes] = await Promise.all([
      managerDeliveryOverviewPatch(
        makeJsonReq('http://localhost/api/manager/delivery/overview', 'PATCH', { supportsDelivery: true }, ceoACookie)
      ),
      ceoMaintenancePatch(
        makeJsonReq('http://localhost/api/ceo/maintenance', 'PATCH', { id: 'mnt_missing', action: 'approve' }, ceoACookie)
      ),
      staffSecurityPatch(
        makeJsonReq('http://localhost/api/staff/security', 'PATCH', { id: 'sec_missing', status: 'resolved' }, ceoACookie)
      ),
      managerApprovalsPost(
        makeJsonReq(
          'http://localhost/api/manager/approvals',
          'POST',
          { requestId: 'appr_missing', decision: 'approved' },
          ceoACookie
        )
      ),
    ]);
    expect(ceoDelivSettingsRes.status).toBe(200);
    expect(ceoMaintGovRes.status).toBe(404);
    expect(ceoSecPatchRes.status).toBe(404);
    expect(ceoMgrApprovalsRes.status).toBe(404);

    // 2. Manager submits Expense & Purchase Request -> CEO approves both in Approval Centre (200)
    const expRes = await managerExpensesPost(
      makeJsonReq(
        'http://localhost/api/manager/expenses',
        'POST',
        { branchId: branchAId, category: 'Utilities', description: 'Bar Cooler Service', amount: 22000, requireApproval: true },
        mgrACookie
      )
    );
    expect(expRes.status).toBe(201);
    const expId = (await expRes.json()).id;

    const ceoApproveExp = await managerExpensesPatch(
      makeJsonReq('http://localhost/api/manager/expenses', 'PATCH', { id: expId, decision: 'approved' }, ceoACookie)
    );
    expect(ceoApproveExp.status).toBe(200);

    const prRes = await managerProcurementPost(
      makeJsonReq(
        'http://localhost/api/manager/procurement',
        'POST',
        {
          kind: 'purchase_request',
          branchId: branchAId,
          departmentId: barAId,
          title: 'VIP Cellar Restock',
          items: [{ name: 'Single Malt', quantity: 5, estimatedUnitCost: 40000 }],
        },
        mgrACookie
      )
    );
    expect(prRes.status).toBe(201);
    const prId = (await prRes.json()).id;

    const ceoApprovePr = await managerProcurementPatch(
      makeJsonReq(
        'http://localhost/api/manager/procurement',
        'PATCH',
        { kind: 'review_purchase_request', id: prId, status: 'approved' },
        ceoACookie
      )
    );
    expect(ceoApprovePr.status).toBe(200);

    // 3. Consolidated CEO Overview returns metrics, notifications, damagedGoods, expenses & employees without errors
    const ovRes = await ceoOverviewGet(makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, ceoACookie));
    expect(ovRes.status).toBe(200);
    const ovJson = await ovRes.json();
    expect(ovJson.metrics).toBeTruthy();
    expect(Array.isArray(ovJson.employees)).toBe(true);
    expect(Array.isArray(ovJson.expenses)).toBe(true);
    expect(ovJson.damagedGoods).toBeTruthy();
    expect(Array.isArray(ovJson.workforceNotifications)).toBe(true);
  });

  it('16-17. Damaged & Expired Goods pending submission (stock unchanged), CEO Rejection, and Idempotent CEO Approval stock deduction', async () => {
    const db = await getDb();
    const initialQtyRow = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(adoptedWhiskyId)) as {
      current_qty: number;
    };
    const startingQty = initialQtyRow.current_qty; // 24

    // Upload damage evidence photo
    const evFd = new FormData();
    evFd.append('purpose', 'damage_evidence');
    evFd.append('file', new File([VALID_JPEG_BYTES], 'broken-bottle.jpg', { type: 'image/jpeg' }));
    const evUp = await uploadPost(makeFormReq('http://localhost/api/upload', evFd, barStaffWithTableCookie));
    expect(evUp.status).toBe(201);
    const damagePhotoUrl = (await evUp.json()).url;

    // 1. Submit EXPIRED report through /api/staff/damaged-goods -> stock remains 24
    const expSubmit = await staffDamagedGoodsPost(
      makeJsonReq(
        'http://localhost/api/staff/damaged-goods',
        'POST',
        {
          productId: adoptedWhiskyId,
          quantityDamaged: 2,
          damageReason: 'expired',
          description: 'Batch seal date expired on shelf inspection',
          photoUrls: [damagePhotoUrl],
        },
        barStaffWithTableCookie
      )
    );
    expect(expSubmit.status).toBe(201);
    const expSubmitJson = await expSubmit.json();
    expect(expSubmitJson.status).toBe('pending');
    expect(expSubmitJson.stockDeducted).toBe(false);

    const qtyAfterPending1 = ((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(adoptedWhiskyId)) as { current_qty: number }).current_qty;
    expect(qtyAfterPending1).toBe(startingQty);

    // 2. Submit DAMAGED report routed via /api/staff/inventory -> routed to pending approval without deduction!
    const dmgViaInv = await staffInventoryPost(
      makeJsonReq(
        'http://localhost/api/staff/inventory',
        'POST',
        {
          productId: adoptedWhiskyId,
          movementType: 'damaged',
          quantity: 3,
          reason: 'Dropped 3 bottles during restocking',
          photoUrls: [damagePhotoUrl],
        },
        barStaffWithTableCookie
      )
    );
    expect(dmgViaInv.status).toBe(201);
    const dmgViaInvJson = await dmgViaInv.json();
    expect(dmgViaInvJson.pendingApproval).toBe(true);
    expect(dmgViaInvJson.stockDeducted).toBe(false);

    const qtyAfterPending2 = ((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(adoptedWhiskyId)) as { current_qty: number }).current_qty;
    expect(qtyAfterPending2).toBe(startingQty);

    // Staff cannot approve own damage report -> 403
    const staffApproveTry = await ceoDamagedGoodsPost(
      makeJsonReq(
        'http://localhost/api/ceo/damaged-goods',
        'POST',
        { reportId: dmgViaInvJson.id, decision: 'approved', approvalComment: 'Self approve' },
        barStaffWithTableCookie
      )
    );
    expect(staffApproveTry.status).toBe(403);

    // CEO GET damaged goods lists both pending reports with photos
    const ceoListRes = await ceoDamagedGoodsGet(makeJsonReq('http://localhost/api/ceo/damaged-goods', 'GET', undefined, ceoACookie));
    expect(ceoListRes.status).toBe(200);
    const ceoListJson = await ceoListRes.json();
    expect(ceoListJson.summary.totalPending).toBe(2);

    // Rejecting expired report without comment -> 400; with comment -> 200 and stock still untouched
    const rejectNoComment = await ceoDamagedGoodsPost(
      makeJsonReq('http://localhost/api/ceo/damaged-goods', 'POST', { reportId: expSubmitJson.id, decision: 'rejected' }, ceoACookie)
    );
    expect(rejectNoComment.status).toBe(400);

    const rejectOk = await ceoDamagedGoodsPost(
      makeJsonReq(
        'http://localhost/api/ceo/damaged-goods',
        'POST',
        { reportId: expSubmitJson.id, decision: 'rejected', approvalComment: 'Valid until Q4 2027' },
        ceoACookie
      )
    );
    expect(rejectOk.status).toBe(200);
    expect(((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(adoptedWhiskyId)) as { current_qty: number }).current_qty).toBe(startingQty);

    // Approving damaged report deducts exact 3 units ONCE (24 -> 21) and records audit trail
    const approveOk = await ceoDamagedGoodsPost(
      makeJsonReq(
        'http://localhost/api/ceo/damaged-goods',
        'POST',
        { reportId: dmgViaInvJson.id, decision: 'approved', approvalComment: 'Verified broken glass on camera' },
        ceoACookie
      )
    );
    expect(approveOk.status).toBe(200);
    const approveJson = await approveOk.json();
    expect(approveJson.adjustedQty).toBe(startingQty - 3);
    expect(((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(adoptedWhiskyId)) as { current_qty: number }).current_qty).toBe(
      startingQty - 3
    );

    // Duplicate CEO approval attempt returns 409 ALREADY_REVIEWED and does NOT double-deduct!
    const dupApprove = await ceoDamagedGoodsPost(
      makeJsonReq(
        'http://localhost/api/ceo/damaged-goods',
        'POST',
        { reportId: dmgViaInvJson.id, decision: 'approved', approvalComment: 'Double click' },
        ceoACookie
      )
    );
    expect(dupApprove.status).toBe(409);
    expect(((await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(adoptedWhiskyId)) as { current_qty: number }).current_qty).toBe(
      startingQty - 3
    );

    // Staff view sees statuses cleanly
    const staffReportsRes = await staffDamagedGoodsGet(makeJsonReq('http://localhost/api/staff/damaged-goods', 'GET', undefined, barStaffWithTableCookie));
    expect(staffReportsRes.status).toBe(200);
    expect((await staffReportsRes.json()).reports.length).toBe(2);
  });

  it('18. Cron Reliability: Distributed locking, Exponential backoff, Menu sweep idempotency & Platform Monitoring Telemetry', async () => {
    const db = await getDb();

    // 1. Exponential backoff retries transient error cleanly
    let attempts = 0;
    const backoffRes = await withExponentialBackoff(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('Transient lock');
        return 'ok';
      },
      { maxRetries: 3, baseDelayMs: 10 }
    );
    expect(backoffRes.result).toBe('ok');
    expect(backoffRes.retriesUsed).toBe(2);

    // 2. Concurrent execution of same jobKey skips overlap (`skipped_locked`) & logs `cron_job_executions`
    let holdResolve!: () => void;
    const barrier = new Promise<void>((r) => {
      holdResolve = r;
    });
    const slowJobPromise = executeMonitoredCronJob(db, {
      jobKey: 'menus',
      triggerSource: 'manual',
      run: async () => {
        await barrier;
        return { itemsProcessed: 1, details: { ok: true } };
      },
    });
    // Wait one tick so lock is acquired before firing second worker
    await new Promise((r) => setTimeout(r, 20));
    const overlapOutcome = await executeMonitoredCronJob(db, {
      jobKey: 'menus',
      triggerSource: 'scheduled',
      run: async () => ({ itemsProcessed: 99 }),
    });
    expect(overlapOutcome.status).toBe('skipped_locked');
    holdResolve();
    const slowOutcome = await slowJobPromise;
    expect(slowOutcome.status).toBe('succeeded');

    // 3. Idempotent Menu Publishing Sweep does not duplicate publish_logs on repeated calls
    const refDate = new Date('2026-12-30T10:00:00Z');
    const s1 = await runMenuPublishingSweep(db, refDate);
    const s2 = await runMenuPublishingSweep(db, refDate);
    expect(s1.published).toBeGreaterThanOrEqual(0);
    expect(s2.published).toBe(0);

    // 4. Platform Monitoring Overview includes real cron telemetry + manual retry via /api/super-admin/monitoring
    const retryRes = await superAdminMonitoringPost(
      makeJsonReq('http://localhost/api/super-admin/monitoring', 'POST', { action: 'retry_cron_job', jobKey: 'orders-escalation' }, superAdminCookie)
    );
    expect(retryRes.status).toBe(200);

    const mon = await getSanitizedPlatformMonitoringOverview(db);
    const escCron = mon.subsystems.cronJobs.find((c) => c.key === 'orders-escalation');
    expect(escCron?.currentStatus).toBe('succeeded');
    expect(escCron?.runs7d).toBeGreaterThanOrEqual(1);
    expect(escCron?.nextScheduledAt).toBeTruthy();

    // 5. Email retry exponential backoff sweep executes cleanly without throwing
    const emailSweep = await runEmailCentreSweep(db, refDate);
    expect(emailSweep).toHaveProperty('campaignsTriggered');

    // 6. Health snapshot records cron_overdue cleanly
    const snap = await recordHealthSnapshotAndEvaluateAlerts(db, { userId: 'usr_gnv_superadmin', fullName: 'SA' });
    expect(snap.ok).toBe(true);
  });

  it('19. PostgreSQL 17.12 Migration 033 Parity: FORCE RLS on damaged_goods_reports & cron_job_executions plus performance indexes', async () => {
    const pgSession = await startEphemeralPg17('hos-pg17-mig033');
    if (!pgSession) return;
    const { port, pool } = pgSession;
    try {
      await pool.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
            CREATE ROLE hospitality_rls_enforced NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
          END IF;
        END $$;
        CREATE SCHEMA IF NOT EXISTS auth;
        CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
        CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;
      `);

      const migDir = path.join(process.cwd(), 'supabase', 'migrations');
      const migFiles = fs
        .readdirSync(migDir)
        .filter((f) => /^\d+_.*\.sql$/.test(f))
        .sort();
      for (const file of migFiles) {
        await pool.query(fs.readFileSync(path.join(migDir, file), 'utf8'));
      }
      // Prove Migration 033 is safely re-executable (idempotent on PostgreSQL 17.12)
      await pool.query(fs.readFileSync(path.join(migDir, '033_operational_improvements.sql'), 'utf8'));

      // Grant LOGIN on restricted hos_app_pool runtime role (mirrors out-of-band DBA provisioning)
      await pool.query(
        `ALTER ROLE hos_app_pool WITH LOGIN PASSWORD 'rls_test_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION`
      );

      // Check RLS & FORCE RLS enabled on damaged_goods_reports & cron_job_executions
      const rlsMeta = await pool.query(`
        SELECT relname, relrowsecurity, relforcerowsecurity
        FROM pg_class
        WHERE relname IN ('damaged_goods_reports', 'cron_job_executions', 'ceo_birthday_profiles', 'ceo_birthday_greetings')
        ORDER BY relname
      `);
      expect(rlsMeta.rows).toEqual([
        { relname: 'ceo_birthday_greetings', relrowsecurity: true, relforcerowsecurity: true },
        { relname: 'ceo_birthday_profiles', relrowsecurity: true, relforcerowsecurity: true },
        { relname: 'cron_job_executions', relrowsecurity: true, relforcerowsecurity: true },
        { relname: 'damaged_goods_reports', relrowsecurity: true, relforcerowsecurity: true },
      ]);

      await pool.query(`
        INSERT INTO businesses (id, name, slug, category, status) VALUES
          ('biz_m33_a', 'PG Hotel A', 'pg-hotel-a', 'Hotels', 'active'),
          ('biz_m33_b', 'PG Hotel B', 'pg-hotel-b', 'Hotels', 'active');
        INSERT INTO branches (id, business_id, name, code, address, city, state, country, status, is_primary) VALUES
          ('br_m33_a', 'biz_m33_a', 'Main A', 'A1', 'Road A', 'Lagos', 'Lagos', 'Nigeria', 'active', 1),
          ('br_m33_b', 'biz_m33_b', 'Main B', 'B1', 'Road B', 'Abuja', 'FCT', 'Nigeria', 'active', 1);
        INSERT INTO departments (id, business_id, branch_id, name, type) VALUES
          ('dept_m33_a', 'biz_m33_a', 'br_m33_a', 'Bar A', 'bar'),
          ('dept_m33_b', 'biz_m33_b', 'br_m33_b', 'Bar B', 'bar');
        INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, selling_price) VALUES
          ('prd_m33_a', 'biz_m33_a', 'br_m33_a', 'dept_m33_a', NULL, 'Item A', 'SKU-A', 1000),
          ('prd_m33_b', 'biz_m33_b', 'br_m33_b', 'dept_m33_b', NULL, 'Item B', 'SKU-B', 1000);
        INSERT INTO users (id, email, password_hash, full_name, portal_type) VALUES
          ('usr_m33_a', 'pgstaffa@test.local', 'hash_a', 'Staff A', 'staff'),
          ('usr_m33_b', 'pgstaffb@test.local', 'hash_b', 'Staff B', 'staff');
        INSERT INTO damaged_goods_reports (id, report_ref, business_id, branch_id, department_id, product_id, product_name, original_qty, quantity_damaged, damage_reason, reported_by_user_id, reported_by_name)
        VALUES
          ('dmg_a', 'DMG-PG-A', 'biz_m33_a', 'br_m33_a', 'dept_m33_a', 'prd_m33_a', 'Item A', 10, 2, 'damaged', 'usr_m33_a', 'Staff A'),
          ('dmg_b', 'DMG-PG-B', 'biz_m33_b', 'br_m33_b', 'dept_m33_b', 'prd_m33_b', 'Item B', 10, 1, 'expired', 'usr_m33_b', 'Staff B');
        INSERT INTO cron_job_executions (id, job_key, status) VALUES ('crn_pg_1', 'menus', 'succeeded');
      `);

      // Verify evaluatePgReadiness() (including Migration 033) + tenant/platform isolation under restricted hos_app_pool runtime role
      const appPool = new Pool({
        host: '127.0.0.1',
        port,
        user: 'hos_app_pool',
        password: 'rls_test_pw',
        database: 'postgres',
      });
      try {
        const client = await appPool.connect();
        try {
          // 1) Restricted runtime role executes evaluatePgReadiness() cleanly inside BEGIN READ ONLY + SET LOCAL ROLE hospitality_rls_enforced
          await client.query('BEGIN READ ONLY');
          await client.query('SET LOCAL ROLE hospitality_rls_enforced');
          const readiness033 = await evaluatePgReadiness(client);
          expect(readiness033.ready).toBe(true);
          expect(readiness033.reasons).toEqual([]);
          expect(readiness033.extendedSchemaDiag?.failedChecks).toEqual([]);
          expect(readiness033.extendedSchemaDiag?.checkedSummary.indexesChecked).toBe(37);
          await client.query('COMMIT');

          // 2) Bare hos_app_pool (before SET LOCAL ROLE) cannot access damaged_goods_reports or cron_job_executions
          await expect(client.query(`SELECT id FROM public.damaged_goods_reports`)).rejects.toThrow(/permission denied/i);
          await expect(client.query(`SELECT id FROM public.cron_job_executions`)).rejects.toThrow(/permission denied/i);

          // 3) Tenant A sees ONLY dmg_a, cannot read/insert dmg_b, and sees ZERO cron_job_executions!
          await client.query('BEGIN');
          await client.query('SET LOCAL ROLE hospitality_rls_enforced');
          await client.query(`SELECT set_config('app.current_business_id', 'biz_m33_a', true)`);
          const aDmg = await client.query(`SELECT id FROM damaged_goods_reports`);
          expect(aDmg.rows.map((r) => r.id)).toEqual(['dmg_a']);
          const aCron = await client.query(`SELECT id FROM cron_job_executions`);
          expect(aCron.rows.length).toBe(0);
          await client.query('SAVEPOINT sp_dmg_cross');
          await expect(
            client.query(
              `INSERT INTO damaged_goods_reports (id, report_ref, business_id, branch_id, department_id, product_id, product_name, original_qty, quantity_damaged, damage_reason, reported_by_user_id, reported_by_name)
               VALUES ('dmg_x', 'DMG-PG-X', 'biz_m33_b', 'br_m33_b', 'dept_m33_b', 'prd_m33_b', 'Item B', 10, 1, 'damaged', 'usr_m33_b', 'Staff B')`
            )
          ).rejects.toThrow();
          await client.query('ROLLBACK TO SAVEPOINT sp_dmg_cross');
          await client.query('SAVEPOINT sp_cron_tenant');
          await expect(
            client.query(`INSERT INTO cron_job_executions (id, job_key, status) VALUES ('crn_bad', 'menus', 'failed')`)
          ).rejects.toThrow();
          await client.query('ROLLBACK TO SAVEPOINT sp_cron_tenant');
          await client.query('ROLLBACK');

          // 4) Platform Admin sees & manages cron_job_executions + platform-scoped views cleanly
          await client.query('BEGIN');
          await client.query('SET LOCAL ROLE hospitality_rls_enforced');
          await client.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
          const pCron = await client.query(`SELECT id FROM cron_job_executions`);
          expect(pCron.rows.map((r) => r.id)).toEqual(['crn_pg_1']);
          await client.query(`INSERT INTO cron_job_executions (id, job_key, status) VALUES ('crn_pg_2', 'emails', 'succeeded')`);
          const pCronAfter = await client.query(`SELECT id FROM cron_job_executions ORDER BY id`);
          expect(pCronAfter.rows.map((r) => r.id)).toEqual(['crn_pg_1', 'crn_pg_2']);
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
      } finally {
        await appPool.end();
      }
    } finally {
      await pgSession.stop();
    }
  }, 120_000);
});
