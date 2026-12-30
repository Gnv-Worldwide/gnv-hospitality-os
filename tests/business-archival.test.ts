import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `hos-archival-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'test-secret-for-archival-suite';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as registerCustomerRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as superAdminOverviewRoute } from '@/app/api/super-admin/overview/route';
import { GET as superAdminEnterpriseRoute } from '@/app/api/super-admin/enterprise/route';
import { GET as superAdminCatalogueRoute } from '@/app/api/super-admin/catalogue/route';
import { GET as publicBusinessesRoute } from '@/app/api/public/businesses/route';
import { GET as marketplaceRoute } from '@/app/api/customer/marketplace/route';
import { GET as storefrontRoute } from '@/app/api/public/businesses/[slug]/route';
import { POST as reviewsPostRoute } from '@/app/api/public/businesses/[slug]/reviews/route';
import { GET as qrResolveRoute } from '@/app/api/public/qr/[token]/route';
import { POST as qrOrderRoute } from '@/app/api/public/qr/order/route';
import { POST as customerOrdersRoute } from '@/app/api/customer/orders/route';
import { POST as customerBookingsRoute } from '@/app/api/customer/bookings/route';
import { createReservation } from '@/lib/domain/reservations';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Business Archival — Super Admin Filtering, Financial Preservation & Public Access Blocking', () => {
  let superAdminCookie = '';
  let customerCookie = '';

  let activeBizId = '';
  let activeBizSlug = '';
  let activeBranchId = '';
  let activeRoomId = '';
  let activeProductId = '';
  let activeTableQr = '';

  let archivedBizId = '';
  let archivedBizSlug = '';
  let archivedBranchId = '';
  let archivedDeptId = '';
  let archivedRoomId = '';
  let archivedProductId = '';
  let archivedTableQr = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saRes = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saRes.status).toBe(200);
    superAdminCookie = saRes.cookie;

    const custRes = await registerCustomerRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Archival Test Customer',
        email: 'customer.archival@test.com',
        password: 'Password123!',
      })
    );
    expect(custRes.status).toBe(201);
    customerCookie = custRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // 1. Register Active Business
    const regActive = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Active Grand Resort',
        category: 'Hotels',
        address: '10 Victoria Island',
        city: 'Lagos',
        ownerName: 'Ada Active',
        ownerEmail: 'owner.active@test.com',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'professional',
      })
    );
    expect(regActive.status).toBe(201);
    const activeData = await regActive.json();
    activeBizId = activeData.business.id;
    activeBizSlug = activeData.business.slug;

    // 2. Register Business to Archive
    const regArchived = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Archived Test Hotel',
        category: 'Hotels',
        address: '99 Test Road',
        city: 'Abuja',
        ownerName: 'Tunde Test',
        ownerEmail: 'owner.archived@test.com',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'professional',
      })
    );
    expect(regArchived.status).toBe(201);
    const archivedData = await regArchived.json();
    archivedBizId = archivedData.business.id;
    archivedBizSlug = archivedData.business.slug;

    // Activate subscriptions so both businesses have full access before archiving the second one
    for (const bizId of [activeBizId, archivedBizId]) {
      await db
        .prepare(
          `UPDATE subscriptions
           SET status = 'active',
               is_trial = 0,
               starts_at = datetime('now'),
               expires_at = datetime('now', '+365 days')
           WHERE business_id = ?`
        )
        .run(bizId);
      await db
        .prepare(
          `UPDATE licences SET status = 'active', expires_at = datetime('now', '+365 days') WHERE business_id = ?`
        )
        .run(bizId);
    }

    // Seed active & archived operational rows + verified subscription payments
    for (const bizId of [activeBizId, archivedBizId]) {
      const branch = (await db
        .prepare(`SELECT id FROM branches WHERE business_id = ? LIMIT 1`)
        .get(bizId)) as { id: string };
      const dept = (await db
        .prepare(`SELECT id FROM departments WHERE business_id = ? ORDER BY created_at ASC LIMIT 1`)
        .get(bizId)) as { id: string };

      const roomCatId = newId('rcat');
      await db
        .prepare(
          `INSERT INTO room_categories (id, business_id, branch_id, name, base_price)
           VALUES (?, ?, ?, 'Deluxe Suite', 45000)`
        )
        .run(roomCatId, bizId, branch.id);

      const roomId = newId('room');
      await db
        .prepare(
          `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status, is_active)
           VALUES (?, ?, ?, ?, '101', 45000, 'available', 1)`
        )
        .run(roomId, bizId, branch.id, roomCatId);

      const prodId = newId('prod');
      await db
        .prepare(
          `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, purchase_price, selling_price, current_qty, is_available, is_active)
           VALUES (?, ?, ?, ?, 'Signature Jollof', ?, 'prepared_food', 3000, 8500, 50, 1, 1)`
        )
        .run(prodId, bizId, branch.id, dept.id, `SKU-${bizId.slice(-6)}`);

      const qrToken = `qr_${bizId}_t01`;
      await db
        .prepare(
          `INSERT INTO tables (id, business_id, branch_id, table_number, status, qr_token)
           VALUES (?, ?, ?, 'Table 01', 'available', ?)`
        )
        .run(newId('tbl'), bizId, branch.id, qrToken);

      await db
        .prepare(
          `UPDATE businesses
           SET verification_status = 'verified', is_marketplace_published = 1
           WHERE id = ?`
        )
        .run(bizId);

      if (bizId === activeBizId) {
        activeBranchId = branch.id;
        activeRoomId = roomId;
        activeProductId = prodId;
        activeTableQr = qrToken;
      } else {
        archivedBranchId = branch.id;
        archivedDeptId = dept.id;
        archivedRoomId = roomId;
        archivedProductId = prodId;
        archivedTableQr = qrToken;
      }
    }

    // Record a verified subscription payment for the business that will be archived
    // so we prove subscription/financial reporting remains intact after archiving.
    const archivedSub = (await db
      .prepare(`SELECT id FROM subscriptions WHERE business_id = ? LIMIT 1`)
      .get(archivedBizId)) as { id: string };
    const archivedInvRow = (await db
      .prepare(`SELECT id FROM subscription_invoices WHERE business_id = ? LIMIT 1`)
      .get(archivedBizId)) as { id: string };
    const payId = newId('spay');
    await db
      .prepare(
        `INSERT INTO subscription_payments (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status)
         VALUES (?, ?, ?, ?, ?, 'paystack', 120000, 'NGN', 'paid')`
      )
      .run(payId, `REF-${Date.now()}`, archivedInvRow.id, archivedBizId, archivedSub.id);
    await db
      .prepare(`UPDATE subscription_invoices SET status = 'paid' WHERE id = ?`)
      .run(archivedInvRow.id);

    // Execute the exact non-destructive archival update on ONLY archivedBizId
    await db
      .prepare(
        `UPDATE businesses
         SET status = 'archived', is_marketplace_published = 0, updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(archivedBizId);
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('hides archived businesses from Super Admin default list & counts while preserving revenue and optional inspection view', async () => {
    const defaultRes = await superAdminOverviewRoute(
      makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, superAdminCookie)
    );
    expect(defaultRes.status).toBe(200);
    const defaultBody = await defaultRes.json();

    expect(defaultBody.kpis.totalBusinesses).toBe(1);
    expect(defaultBody.kpis.archivedBusinesses).toBe(1);
    expect(defaultBody.businesses.map((b: { id: string }) => b.id)).toEqual([activeBizId]);
    // Financial reporting remains completely intact for historical subscription payments
    expect(Number(defaultBody.kpis.grossRevenue)).toBeGreaterThanOrEqual(120000);
    expect(
      defaultBody.payments.some((p: { business_id: string }) => p.business_id === archivedBizId)
    ).toBe(true);

    const archivedOnlyRes = await superAdminOverviewRoute(
      makeJsonReq(
        'http://localhost/api/super-admin/overview?status=archived',
        'GET',
        undefined,
        superAdminCookie
      )
    );
    expect(archivedOnlyRes.status).toBe(200);
    const archivedOnlyBody = await archivedOnlyRes.json();
    expect(archivedOnlyBody.businesses.map((b: { id: string }) => b.id)).toEqual([archivedBizId]);

    const includeArchivedRes = await superAdminOverviewRoute(
      makeJsonReq(
        'http://localhost/api/super-admin/overview?includeArchived=1',
        'GET',
        undefined,
        superAdminCookie
      )
    );
    expect(includeArchivedRes.status).toBe(200);
    const includeArchivedBody = await includeArchivedRes.json();
    expect(includeArchivedBody.businesses).toHaveLength(2);

    const enterpriseRes = await superAdminEnterpriseRoute(
      makeJsonReq('http://localhost/api/super-admin/enterprise', 'GET', undefined, superAdminCookie)
    );
    expect(enterpriseRes.status).toBe(200);
    const enterpriseBody = await enterpriseRes.json();
    expect(enterpriseBody.businesses.map((b: { id: string }) => b.id)).toEqual([activeBizId]);

    const catalogueRes = await superAdminCatalogueRoute(
      makeJsonReq('http://localhost/api/super-admin/catalogue', 'GET', undefined, superAdminCookie)
    );
    expect(catalogueRes.status).toBe(200);
    const catalogueBody = await catalogueRes.json();
    expect(catalogueBody.qrStats.map((b: { id: string }) => b.id)).toEqual([activeBizId]);
  });

  it('blocks archived business across marketplace, storefront, QR scan/order, customer orders, reviews, and bookings without affecting active businesses', async () => {
    const pubListRes = await publicBusinessesRoute(
      makeJsonReq('http://localhost/api/public/businesses', 'GET')
    );
    expect(pubListRes.status).toBe(200);
    const pubSlugs = (await pubListRes.json()).businesses.map((b: { slug: string }) => b.slug);
    expect(pubSlugs).toContain(activeBizSlug);
    expect(pubSlugs).not.toContain(archivedBizSlug);

    const mktRes = await marketplaceRoute(
      makeJsonReq('http://localhost/api/customer/marketplace', 'GET', undefined, customerCookie)
    );
    expect(mktRes.status).toBe(200);
    const mktSlugs = (await mktRes.json()).businesses.map((b: { slug: string }) => b.slug);
    expect(mktSlugs).toContain(activeBizSlug);
    expect(mktSlugs).not.toContain(archivedBizSlug);

    const activeStoreRes = await storefrontRoute(
      makeJsonReq(`http://localhost/api/public/businesses/${activeBizSlug}`, 'GET'),
      { params: Promise.resolve({ slug: activeBizSlug }) }
    );
    expect(activeStoreRes.status).toBe(200);

    const archivedStoreRes = await storefrontRoute(
      makeJsonReq(`http://localhost/api/public/businesses/${archivedBizSlug}`, 'GET'),
      { params: Promise.resolve({ slug: archivedBizSlug }) }
    );
    expect(archivedStoreRes.status).toBe(404);

    const archivedReviewPostRes = await reviewsPostRoute(
      makeJsonReq(
        `http://localhost/api/public/businesses/${archivedBizSlug}/reviews`,
        'POST',
        {
          reviewerName: 'Tester',
          rating: 5,
          comment: 'Should fail',
        },
        customerCookie
      ),
      { params: Promise.resolve({ slug: archivedBizSlug }) }
    );
    expect(archivedReviewPostRes.status).toBe(404);

    const activeQrRes = await qrResolveRoute(
      makeJsonReq(`http://localhost/api/public/qr/${activeTableQr}`, 'GET'),
      { params: Promise.resolve({ token: activeTableQr }) }
    );
    expect(activeQrRes.status).toBe(200);

    const archivedQrRes = await qrResolveRoute(
      makeJsonReq(`http://localhost/api/public/qr/${archivedTableQr}`, 'GET'),
      { params: Promise.resolve({ token: archivedTableQr }) }
    );
    expect(archivedQrRes.status).toBe(404);

    const archivedQrOrderRes = await qrOrderRoute(
      makeJsonReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: archivedTableQr,
        customerName: 'Walk-in Guest',
        items: [{ productId: archivedProductId, quantity: 1 }],
      })
    );
    expect(archivedQrOrderRes.status).toBe(404);

    const activeQrOrderRes = await qrOrderRoute(
      makeJsonReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: activeTableQr,
        customerName: 'Walk-in Guest',
        items: [{ productId: activeProductId, quantity: 1 }],
      })
    );
    expect(activeQrOrderRes.status).toBe(201);

    const archivedCustOrderRes = await customerOrdersRoute(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: archivedBizId,
          branchId: archivedBranchId,
          orderType: 'pickup',
          paymentChoice: 'cash',
          items: [{ productId: archivedProductId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(archivedCustOrderRes.status).toBe(404);

    const activeCustOrderRes = await customerOrdersRoute(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: activeBizId,
          branchId: activeBranchId,
          orderType: 'pickup',
          paymentChoice: 'cash',
          items: [{ productId: activeProductId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(activeCustOrderRes.status).toBe(201);

    const db = await getDb();
    await expect(
      createReservation(db, {
        businessId: archivedBizId,
        branchId: archivedBranchId,
        roomId: archivedRoomId,
        guestName: 'Booking Guest',
        checkInDate: '2027-01-10',
        checkOutDate: '2027-01-12',
      })
    ).rejects.toMatchObject({ status: 404 });

    const archivedBookingRes = await customerBookingsRoute(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: archivedBizId,
          branchId: archivedBranchId,
          roomId: archivedRoomId,
          guestName: 'Archival Test Customer',
          guestPhone: '+2348000000999',
          guestEmail: 'customer.archival@test.com',
          paymentMethod: 'cash',
          checkInDate: '2027-01-10',
          checkOutDate: '2027-01-12',
        },
        customerCookie
      )
    );
    expect(archivedBookingRes.status).toBe(404);

    const activeBookingRes = await customerBookingsRoute(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: activeBizId,
          branchId: activeBranchId,
          roomId: activeRoomId,
          guestName: 'Archival Test Customer',
          guestPhone: '+2348000000999',
          guestEmail: 'customer.archival@test.com',
          paymentMethod: 'cash',
          checkInDate: '2027-01-10',
          checkOutDate: '2027-01-12',
        },
        customerCookie
      )
    );
    expect(activeBookingRes.status).toBe(201);

    // Verify archived business historical records are still intact
    const empRow = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM employees WHERE business_id = ?`)
      .get(archivedBizId) as { cnt: number };
    const branchRow = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM branches WHERE business_id = ?`)
      .get(archivedBizId) as { cnt: number };
    const deptRow = await db
      .prepare(`SELECT id FROM departments WHERE id = ?`)
      .get(archivedDeptId) as { id: string } | undefined;
    expect(Number(empRow.cnt)).toBeGreaterThanOrEqual(1);
    expect(Number(branchRow.cnt)).toBeGreaterThanOrEqual(1);
    expect(deptRow?.id).toBe(archivedDeptId);
  });
});
