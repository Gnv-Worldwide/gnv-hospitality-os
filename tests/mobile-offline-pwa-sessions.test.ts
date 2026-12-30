import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-mobile-offline-pwa-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { GET as meRoute } from '@/app/api/auth/me/route';
import { DELETE as sessionsDeleteRoute, GET as sessionsGetRoute } from '@/app/api/auth/sessions/route';
import { POST as createEmployeeRoute } from '@/app/api/manager/employees/route';
import { POST as managerProductsPost } from '@/app/api/manager/products/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { POST as syncBatchPost } from '@/app/api/sync/batch/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string, userAgent?: string) {
  const h: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': userAgent || 'Mozilla/5.0 (Linux; Android 14; Pixel 8)',
  };
  if (cookie) h.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('HOSPITALITY OS — PWA, Multi-Device Sessions, Remote Revocation & Offline Sync Safeguards', () => {
  let superAdminCookie = '';
  let bizAId = '';
  let branchAId = '';
  let kitchenDeptId = '';
  let barDeptId = '';
  let ceoCookiePhone1 = '';
  let ceoCookieLaptop2 = '';
  let mgrCookie = '';
  let waiterPhoneCookie = '';
  let waiterPhoneSessionId = '';
  let barTabletCookie = '';
  let otherBizCeoCookie = '';

  let foodProdId = '';
  let drinkProdId = '';
  let roomId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Register Business A on Enterprise (includes Offline Mode)
    const regA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Atlantic Mobile Suites',
        category: 'Hotels',
        email: 'ceo@atlanticmobile.test',
        phone: '+2348081002000',
        address: '12 Lekki Phase 1',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'Chinedu Atlantic',
        ownerEmail: 'ceo@atlanticmobile.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jA = await regA.json();
    bizAId = jA.business.id;
    branchAId = jA.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@atlanticmobile.test'`).run();

    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizAId}`,
        'PATCH',
        { action: 'activate', planCode: 'enterprise', extendDays: 365, reason: 'Offline & Mobile test suite' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizAId }) }
    );

    // CEO logs in from two devices: iPhone abroad + Windows Laptop
    const ceoLogin1 = await loginRoute(
      makeJsonReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: 'ceo@atlanticmobile.test', password: 'Password123!' },
        undefined,
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'
      )
    );
    ceoCookiePhone1 = ceoLogin1.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const ceoLogin2 = await loginRoute(
      makeJsonReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: 'ceo@atlanticmobile.test', password: 'Password123!' },
        undefined,
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
      )
    );
    ceoCookieLaptop2 = ceoLogin2.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const depts = (await db
      .prepare(`SELECT id, type FROM departments WHERE business_id = ? AND branch_id = ?`)
      .all(bizAId, branchAId)) as Array<{ id: string; type: string }>;
    kitchenDeptId = depts.find((d) => d.type === 'kitchen')!.id;
    barDeptId = depts.find((d) => d.type === 'bar')!.id;

    // Create Waiter & Bartender staff accounts
    await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Emeka Waiter',
          email: 'waiter@atlanticmobile.test',
          phone: '+2348081002011',
          password: 'Password123!',
          role: 'waiter',
          branchId: branchAId,
          departmentId: kitchenDeptId,
        },
        ceoCookiePhone1
      )
    );
    await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Bisi Bartender',
          email: 'bar@atlanticmobile.test',
          phone: '+2348081002012',
          password: 'Password123!',
          role: 'bar',
          branchId: branchAId,
          departmentId: barDeptId,
        },
        ceoCookiePhone1
      )
    );

    const wLogin = await loginRoute(
      makeJsonReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: 'waiter@atlanticmobile.test', password: 'Password123!' },
        undefined,
        'Mozilla/5.0 (Linux; Android 13; Tecno Spark 10)'
      )
    );
    const wChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        wLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '',
        'Mozilla/5.0 (Linux; Android 13; Tecno Spark 10)'
      )
    );
    waiterPhoneCookie = wChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const bLogin = await loginRoute(
      makeJsonReq(
        'http://localhost/api/auth/login',
        'POST',
        { email: 'bar@atlanticmobile.test', password: 'Password123!' },
        undefined,
        'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)'
      )
    );
    const bChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        bLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '',
        'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)'
      )
    );
    barTabletCookie = bChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Register unrelated Business B for cross-tenant device revocation isolation check
    const regB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Other Hotel Kano',
        category: 'Hotels',
        email: 'ceo@otherkano.test',
        phone: '+2348089990000',
        address: '1 Emir Road',
        city: 'Kano',
        state: 'Kano',
        country: 'Nigeria',
        ownerName: 'Musa Kano',
        ownerEmail: 'ceo@otherkano.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jB = await regB.json();
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@otherkano.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${jB.business.id}`,
        'PATCH',
        { action: 'activate', planCode: 'essential', extendDays: 365, reason: 'Tenant check' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: jB.business.id }) }
    );
    const oLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@otherkano.test',
        password: 'Password123!',
      })
    );
    otherBizCeoCookie = oLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const gmCreate = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Adaeze GM',
          email: 'gm@atlanticmobile.test',
          phone: '+2348081002099',
          password: 'Password123!',
          role: 'manager',
          branchId: branchAId,
        },
        ceoCookiePhone1
      )
    );
    expect(gmCreate.status).toBe(201);
    const gmLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: 'gm@atlanticmobile.test', password: 'Password123!' })
    );
    const gmChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        gmLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    mgrCookie = gmChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create sample meal, drink & room
    const fRes = await managerProductsPost(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          kind: 'product',
          departmentId: kitchenDeptId,
          name: 'Mobile Grilled Tilapia',
          productType: 'prepared_food',
          unit: 'plate',
          openingQty: 20,
          sellingPrice: 7500,
          purchasePrice: 3000,
        },
        mgrCookie
      )
    );
    expect(fRes.status).toBe(201);
    foodProdId = (await fRes.json()).id;

    const dRes = await managerProductsPost(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          kind: 'product',
          departmentId: barDeptId,
          name: 'Chilled Malt Bottle',
          productType: 'beverage',
          unit: 'bottle',
          openingQty: 30,
          sellingPrice: 1500,
          purchasePrice: 700,
        },
        mgrCookie
      )
    );
    expect(dRes.status).toBe(201);
    drinkProdId = (await dRes.json()).id;

    const rCatId = newId('rcat');
    roomId = newId('rm');
    await db
      .prepare(
        `INSERT INTO room_categories (id, business_id, branch_id, name, base_price, max_occupancy)
         VALUES (?, ?, ?, 'Standard Queen', 45000, 2)`
      )
      .run(rCatId, bizAId, branchAId);
    await db
      .prepare(
        `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status)
         VALUES (?, ?, ?, ?, '305', 45000, 'available')`
      )
      .run(roomId, bizAId, branchAId, rCatId);
  });

  afterAll(async () => {
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.rmSync(TEST_DB_PATH, { force: true });
    }
  });

  it('1. PWA manifest, Service Worker & /offline fallback assets are properly configured', () => {
    const manifestPath = path.join(process.cwd(), 'public', 'manifest.webmanifest');
    const swPath = path.join(process.cwd(), 'public', 'sw.js');
    const offlinePagePath = path.join(process.cwd(), 'src', 'app', 'offline', 'page.tsx');

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(manifest.display).toBe('standalone');
    expect(manifest.orientation).toBe('any');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);
    expect(manifest.shortcuts.some((s: { url: string }) => s.url === '/staff')).toBe(true);
    expect(manifest.shortcuts.some((s: { url: string }) => s.url === '/manager')).toBe(true);

    const sw = fs.readFileSync(swPath, 'utf8');
    expect(sw).toContain('hos-sync-queue');
    expect(sw).toContain('/offline');
    expect(sw).toContain('CLEAR_SENSITIVE_CACHE');
    expect(fs.existsSync(offlinePagePath)).toBe(true);
  });

  it('2. Multiple staff devices sync concurrently without duplicates + enforces offline payment safeguards & reservation conflicts', async () => {
    const waiterTxId = `off-waiter-${Date.now()}`;
    const barTxId = `off-bar-${Date.now()}`;
    const wasteTxId = `off-waste-${Date.now()}`;
    const unverifiedTransferTxId = `off-xfer-${Date.now()}`;

    // Waiter (Android phone) & Bartender (iPad) sync offline bills concurrently
    const [resWaiter, resBar] = await Promise.all([
      syncBatchPost(
        makeJsonReq(
          'http://localhost/api/sync/batch',
          'POST',
          {
            items: [
              {
                clientTxId: waiterTxId,
                type: 'customer_bill',
                createdAt: '2026-12-18T08:10:00Z',
                payload: {
                  branchId: branchAId,
                  customerName: 'Phone Offline Diner',
                  customerPhone: '+2348085551234',
                  locationType: 'restaurant_table',
                  tableOrRoomLabel: 'Table T4',
                  items: [{ productId: foodProdId, quantity: 2 }],
                },
              },
            ],
          },
          waiterPhoneCookie
        )
      ),
      syncBatchPost(
        makeJsonReq(
          'http://localhost/api/sync/batch',
          'POST',
          {
            items: [
              {
                clientTxId: barTxId,
                type: 'pos_order',
                createdAt: '2026-12-18T08:11:00Z',
                payload: {
                  branchId: branchAId,
                  customerName: 'iPad Bar Guest',
                  orderType: 'dine_in',
                  items: [{ productId: drinkProdId, quantity: 3 }],
                  payments: [{ method: 'cash', amount: 5062.5 }],
                },
              },
              {
                clientTxId: wasteTxId,
                type: 'stock_wastage',
                createdAt: '2026-12-18T08:12:00Z',
                payload: {
                  productId: drinkProdId,
                  movementType: 'damaged',
                  quantity: 1,
                  reason: 'Broken bottle during offline shift',
                },
              },
            ],
          },
          barTabletCookie
        )
      ),
    ]);

    expect(resWaiter.status).toBe(200);
    expect((await resWaiter.json()).results[0].status).toBe('committed');
    expect(resBar.status).toBe(200);
    const barJson = await resBar.json();
    expect(barJson.results[0].status).toBe('committed');
    expect(barJson.results[1].status).toBe('committed');

    const db = await getDb();
    // Chilled Malt Bottle started at 30: -3 sold - 1 damaged = 26
    const drinkAfter = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(drinkProdId)) as { current_qty: number };
    expect(drinkAfter.current_qty).toBe(26);

    // Replay same Bartender batch -> deduplicated, stock stays 26 (no duplicate deduction!)
    const replayRes = await syncBatchPost(
      makeJsonReq(
        'http://localhost/api/sync/batch',
        'POST',
        {
          items: [
            {
              clientTxId: barTxId,
              type: 'pos_order',
              createdAt: '2026-12-18T08:11:00Z',
              payload: {
                branchId: branchAId,
                customerName: 'iPad Bar Guest',
                orderType: 'dine_in',
                items: [{ productId: drinkProdId, quantity: 3 }],
              },
            },
          ],
        },
        barTabletCookie
      )
    );
    expect((await replayRes.json()).results[0].status).toBe('deduplicated');
    const drinkReplay = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(drinkProdId)) as { current_qty: number };
    expect(drinkReplay.current_qty).toBe(26);

    // Financial safeguard: offline bank_transfer / Paystack must NOT mark order as paid/settled!
    const xferSync = await syncBatchPost(
      makeJsonReq(
        'http://localhost/api/sync/batch',
        'POST',
        {
          items: [
            {
              clientTxId: unverifiedTransferTxId,
              type: 'pos_order',
              createdAt: '2026-12-18T08:15:00Z',
              payload: {
                branchId: branchAId,
                customerName: 'Offline Transfer Diner',
                orderType: 'dine_in',
                items: [{ productId: drinkProdId, quantity: 2 }],
                payments: [{ method: 'bank_transfer', amount: 3375 }],
              },
            },
          ],
        },
        barTabletCookie
      )
    );
    const xferJson = await xferSync.json();
    expect(xferJson.results[0].status).toBe('committed');
    const orderRow = (await db
      .prepare(`SELECT amount_paid, payment_status FROM orders WHERE id = ?`)
      .get(xferJson.results[0].serverEntityId)) as { amount_paid: number; payment_status: string };
    expect(orderRow.amount_paid).toBe(0);
    expect(orderRow.payment_status).toBe('unpaid');
    const pendingPay = (await db
      .prepare(`SELECT status, reconciliation_status, payment_method FROM payments WHERE order_id = ?`)
      .get(xferJson.results[0].serverEntityId)) as { status: string; reconciliation_status: string; payment_method: string };
    expect(pendingPay.status).toBe('pending');
    expect(pendingPay.reconciliation_status).toBe('awaiting_verification');
    expect(pendingPay.payment_method).toBe('bank_transfer');

    // Conflicting walk-in reservation on already booked dates returns 'conflict'
    await db
      .prepare(
        `INSERT INTO reservations (id, booking_ref, business_id, branch_id, room_id, customer_id, guest_name, check_in_date, check_out_date, nights, nightly_rate, subtotal, total_amount, status)
         VALUES (?, 'BK-EXISTS', ?, ?, ?, NULL, 'Existing Guest', '2026-12-28', '2026-12-30', 2, 45000, 90000, 90000, 'confirmed')`
      )
      .run(newId('res'), bizAId, branchAId, roomId);

    const conflictSync = await syncBatchPost(
      makeJsonReq(
        'http://localhost/api/sync/batch',
        'POST',
        {
          items: [
            {
              clientTxId: `off-res-conflict-${Date.now()}`,
              type: 'walk_in_reservation',
              createdAt: '2026-12-18T08:20:00Z',
              payload: {
                branchId: branchAId,
                roomId,
                guestName: 'Conflicting Offline Guest',
                checkInDate: '2026-12-28',
                checkOutDate: '2026-12-30',
              },
            },
            ],
          },
          mgrCookie
        )
      );
    expect(conflictSync.status).toBe(200);
    expect((await conflictSync.json()).results[0].status).toBe('conflict');
  });

  it('3. Device session listing, CEO remote revocation of lost staff phone & cross-tenant session isolation', async () => {
    // CEO inspects both their own sessions (iPhone + Windows) and active team sessions
    const sessRes = await sessionsGetRoute(
      makeJsonReq('http://localhost/api/auth/sessions', 'GET', undefined, ceoCookiePhone1)
    );
    expect(sessRes.status).toBe(200);
    const sessJson = await sessRes.json();
    expect(sessJson.mySessions.length).toBeGreaterThanOrEqual(2);
    const waiterSess = sessJson.teamSessions.find((s: { email: string }) => s.email === 'waiter@atlanticmobile.test');
    expect(waiterSess).toBeTruthy();
    expect(waiterSess.deviceInfo).toContain('Tecno Spark 10');
    waiterPhoneSessionId = waiterSess.id;

    // Cross-tenant CEO cannot revoke Business A's Waiter phone session
    const crossTenantDel = await sessionsDeleteRoute(
      makeJsonReq(
        'http://localhost/api/auth/sessions',
        'DELETE',
        { sessionId: waiterPhoneSessionId },
        otherBizCeoCookie
      )
    );
    expect(crossTenantDel.status).toBe(403);

    // Business A CEO remotely revokes lost Waiter Android phone session
    const ceoRevoke = await sessionsDeleteRoute(
      makeJsonReq(
        'http://localhost/api/auth/sessions',
        'DELETE',
        { sessionId: waiterPhoneSessionId },
        ceoCookiePhone1
      )
    );
    expect(ceoRevoke.status).toBe(200);

    // Revoked Waiter Android token immediately loses access!
    const waiterMe = await meRoute(
      makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, waiterPhoneCookie)
    );
    expect((await waiterMe.json()).user).toBeNull();

    // CEO signs out all other devices (revokes Windows laptop while keeping iPhone abroad logged in)
    const signOutOthers = await sessionsDeleteRoute(
      makeJsonReq(
        'http://localhost/api/auth/sessions',
        'DELETE',
        { revokeAllOthers: true },
        ceoCookiePhone1
      )
    );
    expect(signOutOthers.status).toBe(200);

    const laptopCheck = await meRoute(
      makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, ceoCookieLaptop2)
    );
    expect((await laptopCheck.json()).user).toBeNull();

    const iphoneCheck = await meRoute(
      makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, ceoCookiePhone1)
    );
    expect((await iphoneCheck.json()).user.email).toBe('ceo@atlanticmobile.test');
  });
});
