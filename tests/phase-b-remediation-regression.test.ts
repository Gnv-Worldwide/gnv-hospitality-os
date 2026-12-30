import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-phase-b-remediation-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SESSION_COOKIE_NAME, assertBranchAccessOrAlert } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { closeDbForTest, getDb, newId, withTenantTransaction } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { reviewApprovalRequest, submitApprovalRequest } from '@/lib/domain/approvals';
import { inspectBranchDeletionBlockers, reopenBranchForBusiness } from '@/lib/domain/branches';
import { assignRiderToDelivery, calculateDeliveryQuote, setRiderAvailability } from '@/lib/domain/delivery';
import { getOrCreateCustomerFolio } from '@/lib/domain/folios';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { createReservation } from '@/lib/domain/reservations';
import { evaluateMenuForBusiness } from '@/lib/menu/scheduler';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { GET as listSessionsRoute, DELETE as deleteSessionRoute } from '@/app/api/auth/sessions/route';
import { POST as createBranchRoute } from '@/app/api/manager/branches/route';
import { PATCH as patchBranchDetailRoute, DELETE as deleteBranchRoute } from '@/app/api/manager/branches/[id]/route';
import { POST as createDeptRoute, PATCH as patchDeptRoute } from '@/app/api/manager/departments/route';
import { POST as createEmployeeRoute } from '@/app/api/manager/employees/route';
import { GET as managerHrGetRoute, POST as managerHrPostRoute } from '@/app/api/manager/hr/route';
import { POST as managerProductsPostRoute } from '@/app/api/manager/products/route';
import { GET as managerMenuGetRoute, POST as managerMenuPostRoute } from '@/app/api/manager/menu/route';
import { PATCH as managerPaymentSettingsPatchRoute } from '@/app/api/manager/payments/settings/route';
import { POST as deliveryZonePostRoute, PATCH as deliveryZonePatchRoute } from '@/app/api/manager/delivery/zones/route';
import { POST as assignDeliveryRoute } from '@/app/api/manager/delivery/assign/route';
import { POST as createRiderRoute, PATCH as patchRiderRoute } from '@/app/api/manager/delivery/riders/route';
import { GET as procurementGetRoute, POST as procurementPostRoute } from '@/app/api/manager/procurement/route';
import { POST as purchaseOrderPostRoute } from '@/app/api/manager/purchase-orders/route';
import { PATCH as lossPreventionPatchRoute } from '@/app/api/manager/loss-prevention/route';
import { PATCH as managerHrPatchRoute } from '@/app/api/manager/hr/route';
import { POST as staffApprovalsPostRoute } from '@/app/api/staff/approvals/route';
import { POST as syncBatchPostRoute } from '@/app/api/sync/batch/route';
import { POST as staffHrPostRoute } from '@/app/api/staff/hr/route';
import { GET as staffCashierGetRoute, POST as staffCashierPostRoute } from '@/app/api/staff/cashier/route';
import { POST as staffOrderPaymentRoute } from '@/app/api/staff/orders/[id]/payment/route';
import { GET as staffWorkspaceRoute } from '@/app/api/staff/workspace/route';
import {
  GET as guestIdGetRoute,
  PATCH as guestIdPatchRoute,
  DELETE as guestIdDeleteRoute,
} from '@/app/api/staff/reception/guest-id/[registrationId]/route';
import { GET as accountantFolioGetRoute } from '@/app/api/accountant/folios/[id]/route';
import { POST as accountantFolioPayRoute } from '@/app/api/accountant/folios/[id]/pay/route';
import { POST as accountantFolioRefundRoute } from '@/app/api/accountant/folios/[id]/refund/route';
import { POST as accountantTransferReviewRoute } from '@/app/api/accountant/transfers/review/route';
import { PATCH as riderWorkspacePatchRoute } from '@/app/api/rider/workspace/route';
import { POST as customerOrderPostRoute } from '@/app/api/customer/orders/route';
import { GET as publicBusinessGetRoute } from '@/app/api/public/businesses/[slug]/route';
import { POST as publicQrOrderPostRoute } from '@/app/api/public/qr/order/route';
import { POST as registerCustomerRoute } from '@/app/api/auth/register/route';
import { BranchReopenLimitWarning } from '@/components/manager/BranchManagementPanel';
import { CartConflictModal, buildPendingCartConflict } from '@/components/customer/CartContext';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Phase B Audit Remediation — Security, Concurrency, Delegation & UI Regressions', () => {
  let bizId = '';
  let ceoUserId = '';
  let ceoCookie = '';
  let gmCookie = '';
  let branchAId = '';
  let deptAId = '';
  let branchBId = '';
  let deptBId = '';
  let bmACookie = '';
  let bmAUserId = '';
  let bmBCookie = '';
  let prodAId = '';
  let prodBId = '';
  let ingBId = '';
  let roomBId = '';
  let tableAId = '';
  let tableBId = '';
  let tableAQrToken = '';
  let orderAId = '';
  let orderBId = '';
  let deliveryAId = '';
  let riderBId = '';
  let zoneBId = '';
  let customerCookie = '';
  let customerId = '';
  let customerUserId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const regRes = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Crescent Bay Resorts',
        category: 'Hotels',
        address: '15 Admiralty Way',
        city: 'Lagos',
        ownerName: 'Chidi Okafor',
        ownerEmail: 'ceo@crescentbay.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
        planCode: 'enterprise',
        startMode: 'pay_now',
      })
    );
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    bizId = regJson.business.id;
    branchAId = regJson.business.primaryBranchId;
    await db.prepare(`UPDATE subscriptions SET status = 'active' WHERE business_id = ?`).run(bizId);

    const ceoRow = (await db.prepare(`SELECT owner_user_id FROM businesses WHERE id = ?`).get(bizId)) as {
      owner_user_id: string;
    };
    ceoUserId = ceoRow.owner_user_id;

    const deptARow = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? LIMIT 1`)
      .get(bizId, branchAId)) as { id: string };
    deptAId = deptARow.id;

    const ceoLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@crescentbay.test',
        password: 'Password123!',
      })
    );
    expect(ceoLogin.status).toBe(200);
    ceoCookie = ceoLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create General Manager (company-wide non-CEO)
    const gmRes = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ada General Manager',
          email: 'gm@crescentbay.test',
          password: 'Password123!',
          role: 'manager',
          branchId: branchAId,
        },
        ceoCookie
      )
    );
    expect(gmRes.status).toBe(201);
    const gmLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'gm@crescentbay.test',
        password: 'Password123!',
      })
    );
    const gmChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        gmLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    gmCookie = gmChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create Branch B & Department B
    const bCreate = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        {
          name: 'Crescent Abuja',
          code: 'CBR-ABJ',
          address: '42 Maitama Crescent',
          city: 'Abuja',
          country: 'Nigeria',
        },
        ceoCookie
      )
    );
    expect(bCreate.status).toBe(201);
    branchBId = (await bCreate.json()).id;

    const dBRes = await createDeptRoute(
      makeJsonReq(
        'http://localhost/api/manager/departments',
        'POST',
        { branchId: branchBId, name: 'Abuja Kitchen', type: 'kitchen' },
        ceoCookie
      )
    );
    expect(dBRes.status).toBe(201);
    deptBId = (await dBRes.json()).id;

    // Restricted Branch Manager A and Branch Manager B
    const bmARes = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Tunde BranchA Mgr',
          email: 'bma@crescentbay.test',
          password: 'Password123!',
          role: 'branch_manager',
          branchId: branchAId,
        },
        ceoCookie
      )
    );
    expect(bmARes.status).toBe(201);
    const bmAJson = await bmARes.json();
    bmAUserId = bmAJson.userId;

    const bmALogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'bma@crescentbay.test',
        password: 'Password123!',
      })
    );
    const bmAChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        bmALogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    bmACookie = bmAChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const bmBRes = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Kemi BranchB Mgr',
          email: 'bmb@crescentbay.test',
          password: 'Password123!',
          role: 'branch_manager',
          branchId: branchBId,
        },
        ceoCookie
      )
    );
    expect(bmBRes.status).toBe(201);
    const bmBLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'bmb@crescentbay.test',
        password: 'Password123!',
      })
    );
    const bmBChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        bmBLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    bmBCookie = bmBChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Products A & B (created by operational General Manager)
    const pARes = await managerProductsPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        { departmentId: deptAId, name: 'Lagos Jollof', sellingPrice: 5000, openingQty: 25 },
        gmCookie
      )
    );
    expect(pARes.status).toBe(201);
    prodAId = (await pARes.json()).id;

    const pBRes = await managerProductsPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        { departmentId: deptBId, name: 'Abuja Suya', sellingPrice: 6000, openingQty: 25 },
        gmCookie
      )
    );
    expect(pBRes.status).toBe(201);
    prodBId = (await pBRes.json()).id;

    const ingBRes = await managerProductsPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        { departmentId: deptBId, name: 'Raw Beef B', sellingPrice: 2000, openingQty: 50, productType: 'ingredient' },
        gmCookie
      )
    );
    expect(ingBRes.status).toBe(201);
    ingBId = (await ingBRes.json()).id;

    // Room & Tables
    const catRes = await managerProductsPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'room_category', branchId: branchBId, name: 'Abuja Suite', basePrice: 80000 },
        gmCookie
      )
    );
    expect(catRes.status).toBe(201);
    const catBId = (await catRes.json()).id;

    const rmRes = await managerProductsPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'room', branchId: branchBId, categoryId: catBId, roomNumber: 'ABJ-201', pricePerNight: 80000 },
        gmCookie
      )
    );
    expect(rmRes.status).toBe(201);
    roomBId = (await rmRes.json()).id;

    const tblARes = await managerProductsPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'table', branchId: branchAId, tableNumber: 'TA-1', capacity: 4 },
        gmCookie
      )
    );
    expect(tblARes.status).toBe(201);
    const tblAJson = await tblARes.json();
    tableAId = tblAJson.id;
    tableAQrToken = tblAJson.qrToken;

    const tblBRes = await managerProductsPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'table', branchId: branchBId, tableNumber: 'TB-1', capacity: 4 },
        gmCookie
      )
    );
    expect(tblBRes.status).toBe(201);
    tableBId = (await tblBRes.json()).id;

    // Zone B & Rider B (created by operational General Manager)
    const zBRes = await deliveryZonePostRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/zones',
        'POST',
        { branchId: branchBId, name: 'Wuse II Zone', deliveryFee: 2500 },
        gmCookie
      )
    );
    expect(zBRes.status).toBe(201);
    zoneBId = (await zBRes.json()).zone.id;

    const rBRes = await createRiderRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'POST',
        {
          fullName: 'Abuja Dispatch Rider',
          email: 'riderb@crescentbay.test',
          phone: '08077771111',
          password: 'Password123!',
          branchId: branchBId,
          riderType: 'in_house',
        },
        gmCookie
      )
    );
    expect(rBRes.status).toBe(201);
    riderBId = (await rBRes.json()).rider.id;

    // Customer account + Orders A/B + Delivery A
    const custReg = await registerCustomerRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Sade Guest',
        email: 'sade.guest@crescentbay.test',
        phone: '08099990001',
        password: 'Password123!',
      })
    );
    expect(custReg.status).toBe(201);
    const custLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'sade.guest@crescentbay.test',
        password: 'Password123!',
      })
    );
    customerCookie = custLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    const custRow = (await db
      .prepare(`SELECT c.id AS cust_id, u.id AS user_id FROM customers c JOIN users u ON u.id = c.user_id WHERE LOWER(u.email) = 'sade.guest@crescentbay.test'`)
      .get()) as { cust_id: string; user_id: string };
    customerId = custRow.cust_id;
    customerUserId = custRow.user_id;

    const ordA = await createAndRouteOrder(db, {
      businessId: bizId,
      branchId: branchAId,
      customerId,
      customerName: 'Sade Guest',
      orderType: 'delivery',
      deliveryAddress: 'Victoria Island, Lagos',
      deliveryFee: 1000,
      items: [{ productId: prodAId, quantity: 1 }],
      createdByUserId: ceoUserId,
      createdByName: 'Chidi Okafor',
    });
    orderAId = ordA.orderId;
    const delA = (await db.prepare(`SELECT id FROM deliveries WHERE order_id = ?`).get(orderAId)) as { id: string };
    deliveryAId = delA.id;

    const ordB = await createAndRouteOrder(db, {
      businessId: bizId,
      branchId: branchBId,
      customerId,
      customerName: 'Sade Guest',
      orderType: 'dine_in',
      tableId: tableBId,
      items: [{ productId: prodBId, quantity: 1 }],
      createdByUserId: ceoUserId,
      createdByName: 'Chidi Okafor',
    });
    orderBId = ordB.orderId;
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('H-1 & M-9 & M-10: blocks reopen after archive/downgrade, detects virtual_payment_accounts blockers & concurrent guards', async () => {
    const db = await getDb();

    // Post-downgrade occupied quota enforcement (Essential allows 1 branch; 0 active + 2 temporarily closed = 2 occupied > 1)
    const testBRes = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        { name: 'Closing Annex', code: 'CBR-CL1', address: '1 Annex Rd', city: 'Lagos', country: 'Nigeria' },
        ceoCookie
      )
    );
    expect(testBRes.status).toBe(201);
    const closedBId = (await testBRes.json()).id;

    await patchBranchDetailRoute(
      makeJsonReq(`http://localhost/api/manager/branches/${closedBId}`, 'PATCH', { action: 'temporarily_close', reason: 'Renovation' }, ceoCookie),
      { params: Promise.resolve({ id: closedBId }) }
    );
    await patchBranchDetailRoute(
      makeJsonReq(`http://localhost/api/manager/branches/${branchBId}`, 'PATCH', { action: 'temporarily_close', reason: 'Hold' }, ceoCookie),
      { params: Promise.resolve({ id: branchBId }) }
    );
    await patchBranchDetailRoute(
      makeJsonReq(`http://localhost/api/manager/branches/${branchAId}`, 'PATCH', { action: 'temporarily_close', reason: 'Pause' }, ceoCookie),
      { params: Promise.resolve({ id: branchAId }) }
    );

    // Downgrade max_branches to 1 while 0 active + 3 temporarily_closed (occupied = 3 > 1)
    await db.prepare(`UPDATE subscriptions SET max_branches = 1, plan_name = 'Essential Plan' WHERE business_id = ?`).run(bizId);

    const reopenDowngraded = await patchBranchDetailRoute(
      makeJsonReq(`http://localhost/api/manager/branches/${branchBId}`, 'PATCH', { action: 'reopen' }, ceoCookie),
      { params: Promise.resolve({ id: branchBId }) }
    );
    expect(reopenDowngraded.status).toBe(403);
    expect((await reopenDowngraded.json()).error).toContain('occupied');

    // Archive excess branch & restore plan limit -> reopen succeeds, and archived branch CANNOT be reopened
    const archiveExcess = await patchBranchDetailRoute(
      makeJsonReq(`http://localhost/api/manager/branches/${closedBId}`, 'PATCH', { action: 'archive', reason: 'Retired', confirm: true }, ceoCookie),
      { params: Promise.resolve({ id: closedBId }) }
    );
    expect(archiveExcess.status).toBe(200);

    await db.prepare(`UPDATE subscriptions SET max_branches = 5, plan_name = 'Enterprise Plan' WHERE business_id = ?`).run(bizId);

    const reopenArchived = await patchBranchDetailRoute(
      makeJsonReq(`http://localhost/api/manager/branches/${closedBId}`, 'PATCH', { action: 'reopen' }, ceoCookie),
      { params: Promise.resolve({ id: closedBId }) }
    );
    expect(reopenArchived.status).toBe(409);

    // Concurrent reopen & archive -> never leaves archived branch reopened
    await Promise.allSettled([
      reopenBranchForBusiness(
        {
          sessionId: 's', userId: ceoUserId, fullName: 'Chidi', email: 'ceo@crescentbay.test',
          portalType: 'ceo', role: 'ceo', permissions: [], businessId: bizId, branchId: branchAId,
          delegatedBranchIds: [], departmentId: null, departmentType: null, departmentName: null, employeeId: 'e',
          customerId: null, platformRole: null,
          riderId: null, riderType: null, expiresAt: new Date(Date.now() + 60000).toISOString(),
        },
        {
          userId: ceoUserId, employeeId: 'e', businessId: bizId, branchId: branchAId, delegatedBranchIds: [],
          departmentId: null, portalType: 'ceo', role: 'ceo', permissions: [], permissionsSet: new Set(), isCeo: true,
        },
        closedBId,
        'Concurrent test'
      ),
    ]);
    const postArchRow = (await db.prepare(`SELECT status FROM branches WHERE id = ?`).get(closedBId)) as { status: string };
    expect(postArchRow.status).toBe('archived');

    // Reopen A and B cleanly for remaining tests
    expect(
      (await patchBranchDetailRoute(
        makeJsonReq(`http://localhost/api/manager/branches/${branchAId}`, 'PATCH', { action: 'reopen' }, ceoCookie),
        { params: Promise.resolve({ id: branchAId }) }
      )).status
    ).toBe(200);
    expect(
      (await patchBranchDetailRoute(
        makeJsonReq(`http://localhost/api/manager/branches/${branchBId}`, 'PATCH', { action: 'reopen' }, ceoCookie),
        { params: Promise.resolve({ id: branchBId }) }
      )).status
    ).toBe(200);

    // virtual_payment_accounts deletion blocker
    const vpaBranchRes = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        { name: 'VPA Check Branch', code: 'CBR-VPA', address: '9 Marina', city: 'Lagos', country: 'Nigeria' },
        ceoCookie
      )
    );
    expect(vpaBranchRes.status).toBe(201);
    const vpaBranchId = (await vpaBranchRes.json()).id;
    await db
      .prepare(
        `INSERT INTO virtual_payment_accounts (id, business_id, branch_id, provider, bank_name, account_number, account_name, transaction_ref, expected_amount)
         VALUES (?, ?, ?, 'paystack', 'Wema Bank', '9911223344', 'Crescent Bay', ?, 5000)`
      )
      .run(newId('vpa'), bizId, vpaBranchId, `VPA-TX-${Date.now()}`);

    const blockers = await inspectBranchDeletionBlockers(db, bizId, vpaBranchId);
    expect(blockers.canDelete).toBe(false);
    expect(blockers.blockers.some((b) => b.table === 'virtual_payment_accounts')).toBe(true);

    const vpaDelRes = await deleteBranchRoute(
      makeJsonReq(`http://localhost/api/manager/branches/${vpaBranchId}`, 'DELETE', { reason: 'Try delete' }, ceoCookie),
      { params: Promise.resolve({ id: vpaBranchId }) }
    );
    expect(vpaDelRes.status).toBe(409);
  });

  it('H-2: protects CEO & other-branch sessions from restricted managers and general managers', async () => {
    const db = await getDb();

    // Restricted BM A lists sessions -> must NOT see CEO or BM B
    const bmListRes = await listSessionsRoute(
      makeJsonReq('http://localhost/api/auth/sessions', 'GET', undefined, bmACookie)
    );
    expect(bmListRes.status).toBe(200);
    const bmSessions = (await bmListRes.json()).teamSessions as Array<{ userId: string; id: string }>;
    expect(bmSessions.some((s) => s.userId === ceoUserId)).toBe(false);
    expect(bmSessions.some((s) => s.id && s.userId === bmAUserId)).toBe(true);

    // Non-CEO General Manager lists sessions -> still must NOT see CEO
    const gmListRes = await listSessionsRoute(
      makeJsonReq('http://localhost/api/auth/sessions', 'GET', undefined, gmCookie)
    );
    expect(gmListRes.status).toBe(200);
    const gmSessions = (await gmListRes.json()).teamSessions as Array<{ userId: string }>;
    expect(gmSessions.some((s) => s.userId === ceoUserId)).toBe(false);

    // Look up active CEO and BM-B session IDs
    const ceoSessRow = (await db
      .prepare(`SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL LIMIT 1`)
      .get(ceoUserId)) as { id: string };
    const bmBSessRow = (await db
      .prepare(`SELECT s.id FROM sessions s JOIN employees e ON e.user_id = s.user_id WHERE e.business_id = ? AND e.branch_id = ? AND s.revoked_at IS NULL LIMIT 1`)
      .get(bizId, branchBId)) as { id: string };

    // BM A cannot revoke CEO session or BM B session; GM also cannot revoke CEO session
    const bmRevokeCeo = await deleteSessionRoute(
      makeJsonReq('http://localhost/api/auth/sessions', 'DELETE', { sessionId: ceoSessRow.id }, bmACookie)
    );
    expect(bmRevokeCeo.status).toBe(403);

    const gmRevokeCeo = await deleteSessionRoute(
      makeJsonReq('http://localhost/api/auth/sessions', 'DELETE', { sessionId: ceoSessRow.id }, gmCookie)
    );
    expect(gmRevokeCeo.status).toBe(403);

    const bmRevokeB = await deleteSessionRoute(
      makeJsonReq('http://localhost/api/auth/sessions', 'DELETE', { sessionId: bmBSessRow.id }, bmACookie)
    );
    expect(bmRevokeB.status).toBe(403);

    // Ensure CEO session remains unrevoked
    const ceoStillValid = (await db
      .prepare(`SELECT revoked_at FROM sessions WHERE id = ?`)
      .get(ceoSessRow.id)) as { revoked_at: string | null };
    expect(ceoStillValid.revoked_at).toBeNull();
  });

  it('H-3: prevents cross-branch HR leave/disciplinary/payroll leakage and invalid shift scheduling', async () => {
    const db = await getDb();
    const bmBEmp = (await db
      .prepare(`SELECT id, user_id FROM employees WHERE business_id = ? AND branch_id = ? LIMIT 1`)
      .get(bizId, branchBId)) as { id: string; user_id: string };
    const bmAEmp = (await db
      .prepare(`SELECT id FROM employees WHERE business_id = ? AND branch_id = ? AND user_id = ?`)
      .get(bizId, branchAId, bmAUserId)) as { id: string };

    await db
      .prepare(
        `INSERT INTO employee_leave_requests (id, business_id, employee_id, user_id, leave_type, start_date, end_date, reason)
         VALUES (?, ?, ?, ?, 'annual', '2026-12-26', '2026-12-28', 'Branch B Leave Secret')`
      )
      .run(newId('lv'), bizId, bmBEmp.id, bmBEmp.user_id);

    await db
      .prepare(
        `INSERT INTO employee_disciplinary_records (id, business_id, employee_id, severity, summary)
         VALUES (?, ?, ?, 'written', 'Branch B Confidential Warning')`
      )
      .run(newId('disc'), bizId, bmBEmp.id);

    await db
      .prepare(
        `INSERT INTO payroll_runs (id, payroll_ref, business_id, branch_id, period_label, period_start, period_end, total_gross, total_tax, total_deductions, total_net, currency, created_by_user_id)
         VALUES (?, ?, ?, NULL, 'Company-Wide HQ Payroll', '2026-12-01', '2026-12-31', 100000, 5000, 0, 95000, 'NGN', ?)`
      )
      .run(newId('prun'), `PR-${Date.now()}`, bizId, ceoUserId);

    const hrRes = await managerHrGetRoute(makeJsonReq('http://localhost/api/manager/hr', 'GET', undefined, bmACookie));
    expect(hrRes.status).toBe(200);
    const hrJson = await hrRes.json();
    expect(JSON.stringify(hrJson.leaveRequests)).not.toContain('Branch B Leave Secret');
    expect(JSON.stringify(hrJson.disciplinaryRecords)).not.toContain('Branch B Confidential Warning');
    expect(JSON.stringify(hrJson.payrollRuns)).not.toContain('Company-Wide HQ Payroll');

    // Cross-branch departmentId in shift_schedule rejected
    const badDeptSched = await managerHrPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'POST',
        { kind: 'shift_schedule', employeeId: bmAEmp.id, departmentId: deptBId, shiftDate: '2026-12-29' },
        bmACookie
      )
    );
    expect(badDeptSched.status).toBe(400);
  });

  it('H-4 & H-5 & H-6: blocks cross-branch recipes, room categories, menu schedules/overrides, and delivery zone hijacking', async () => {
    // Recipe with another branch's ingredient rejected
    const badRecipe = await managerProductsPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          kind: 'recipe',
          productId: prodAId,
          ingredients: [{ ingredientProductId: ingBId, quantityRequired: 1, unit: 'kg' }],
        },
        bmACookie
      )
    );
    expect(badRecipe.status).toBe(400);

    // Room creation with Branch B category on Branch A rejected
    const catBRow = (await (await getDb())
      .prepare(`SELECT id FROM room_categories WHERE business_id = ? AND branch_id = ? LIMIT 1`)
      .get(bizId, branchBId)) as { id: string };
    const badRoom = await managerProductsPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          kind: 'room',
          branchId: branchAId,
          categoryId: catBRow.id,
          roomNumber: 'HIJACK-1',
          pricePerNight: 50000,
        },
        bmACookie
      )
    );
    expect(badRoom.status).toBe(400);

    // Menu adopt_catalogue department/branch mismatch rejected
    const badAdopt = await managerMenuPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        { action: 'adopt_catalogue', branchId: branchAId, departmentId: deptBId, selections: [] },
        gmCookie
      )
    );
    expect(badAdopt.status).toBe(400);

    // BM B assigns schedule on Branch B product; BM A tries remove_schedule -> 403
    const schedRes = await managerMenuPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        { action: 'assign_schedule', productId: prodBId, branchId: branchBId, dayOfWeek: 1 },
        bmBCookie
      )
    );
    expect(schedRes.status).toBe(201);
    const schedRow = (await (await getDb())
      .prepare(`SELECT id FROM menu_schedules WHERE business_id = ? AND product_id = ? LIMIT 1`)
      .get(bizId, prodBId)) as { id: string };

    const stealSchedDel = await managerMenuPostRoute(
      makeJsonReq('http://localhost/api/manager/menu', 'POST', { action: 'remove_schedule', scheduleId: schedRow.id }, bmACookie)
    );
    expect(stealSchedDel.status).toBe(403);

    // BM A tries copy_day_schedule for Branch B -> 403
    const stealCopyDay = await managerMenuPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        { action: 'copy_day_schedule', branchId: branchBId, sourceDay: 1, targetDays: [2] },
        bmACookie
      )
    );
    expect(stealCopyDay.status).toBe(403);

    // Special override with cross-branch product rejected
    const badOverride = await managerMenuPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        {
          action: 'create_special_override',
          branchId: branchAId,
          overrideDate: '2026-12-31',
          title: 'NYE',
          items: [{ productId: prodBId, specialPrice: 4000 }],
        },
        bmACookie
      )
    );
    expect(badOverride.status).toBe(400);

    // BM B creates special override -> BM A cannot toggle it
    const ovdBRes = await managerMenuPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        {
          action: 'create_special_override',
          branchId: branchBId,
          overrideDate: '2026-12-31',
          title: 'Abuja Gala',
          items: [{ productId: prodBId, specialPrice: 7000 }],
        },
        bmBCookie
      )
    );
    expect(ovdBRes.status).toBe(201);
    const ovdBId = (await ovdBRes.json()).id;

    const hijackToggle = await managerMenuPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        { action: 'toggle_special_override', overrideId: ovdBId, isActive: false },
        bmACookie
      )
    );
    expect(hijackToggle.status).toBe(403);

    // Delivery zone PATCH hijacking: BM A supplies branchId = branchAId while targeting zoneBId -> 403!
    const zoneHijack = await deliveryZonePatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/zones',
        'PATCH',
        { id: zoneBId, branchId: branchAId, name: 'Hijacked Zone', deliveryFee: 500 },
        bmACookie
      )
    );
    expect(zoneHijack.status).toBe(403);
  });

  it('H-7 & H-8: validates approval entities and offline sync room branch matching', async () => {
    const db = await getDb();

    // Staff/BM A tries submitting approval referencing Branch B product under Branch A
    const badApr = await staffApprovalsPostRoute(
      makeJsonReq(
        'http://localhost/api/staff/approvals',
        'POST',
        {
          branchId: branchAId,
          departmentId: deptAId,
          requestType: 'price_change',
          entityType: 'product',
          entityId: prodBId,
          payload: { newSellingPrice: 10 },
          reason: 'Manipulate Branch B price',
        },
        bmACookie
      )
    );
    expect(badApr.status).toBe(403);

    // Direct domain check on submitApprovalRequest & reviewApprovalRequest
    await expect(
      submitApprovalRequest(db, {
        businessId: bizId,
        branchId: branchAId,
        departmentId: deptAId,
        requestedByUserId: bmAUserId,
        requestedByName: 'BM A',
        requestType: 'sale_reversal',
        entityType: 'order',
        entityId: orderBId,
        payload: {},
        reason: 'Reversal on another branch order',
      })
    ).rejects.toThrow();

    // Pre-existing tampered approval row cannot be approved by reviewApprovalRequest
    const tamperedAprId = newId('apr');
    await db
      .prepare(
        `INSERT INTO approval_requests (id, business_id, branch_id, department_id, requested_by_user_id, requested_by_name, request_type, entity_type, entity_id, payload_json, reason)
         VALUES (?, ?, ?, ?, ?, 'Attacker', 'price_change', 'product', ?, '{"newSellingPrice":1}', 'Tampered')`
      )
      .run(tamperedAprId, bizId, branchAId, deptAId, bmAUserId, prodBId);
    await expect(
      reviewApprovalRequest(db, {
        businessId: bizId,
        requestId: tamperedAprId,
        decision: 'approved',
        reviewedByUserId: ceoUserId,
        reviewedByName: 'Chidi',
      })
    ).rejects.toThrow();

    // Offline sync walk-in reservation attempting to reserve Branch B room under Branch A -> rejected
    const syncRes = await syncBatchPostRoute(
      makeJsonReq(
        'http://localhost/api/sync/batch',
        'POST',
        {
          items: [
            {
              clientTxId: `sync-room-mismatch-${Date.now()}`,
              type: 'walk_in_reservation',
              createdAt: new Date().toISOString(),
              payload: {
                branchId: branchAId,
                roomId: roomBId,
                guestName: 'Offline Guest',
                guestPhone: '08011112222',
                checkInDate: '2027-01-10',
                checkOutDate: '2027-01-12',
              },
            },
          ],
        },
        bmACookie
      )
    );
    expect(syncRes.status).toBe(200);
    const syncJson = await syncRes.json();
    expect(syncJson.results[0].status).toBe('rejected');
    expect(String(syncJson.results[0].error)).toMatch(/branch/i);

    await expect(
      createReservation(db, {
        businessId: bizId,
        branchId: branchAId,
        roomId: roomBId,
        guestName: 'Direct Caller',
        checkInDate: '2027-01-14',
        checkOutDate: '2027-01-15',
      })
    ).rejects.toThrow();
  });

  it('M-11: blocks clock-in, rider go-online, and department edits/reactivation on temporarily closed branches', async () => {
    const closeB = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${branchBId}`,
        'PATCH',
        { action: 'temporarily_close', reason: 'Closed check' },
        ceoCookie
      ),
      { params: Promise.resolve({ id: branchBId }) }
    );
    expect(closeB.status).toBe(200);

    // Staff clock-in on closed Branch B blocked (403)
    const clockInRes = await staffHrPostRoute(
      makeJsonReq('http://localhost/api/staff/hr', 'POST', { action: 'clock_in' }, bmBCookie)
    );
    expect(clockInRes.status).toBe(403);

    // Rider go-online on closed Branch B blocked (domain & API)
    const db = await getDb();
    await expect(setRiderAvailability(db, riderBId, 'available')).rejects.toThrow();

    const rLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'riderb@crescentbay.test',
        password: 'Password123!',
      })
    );
    const rChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        rLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    const rCookie = rChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    const rOnline = await riderWorkspacePatchRoute(
      makeJsonReq('http://localhost/api/rider/workspace', 'PATCH', { availabilityStatus: 'available' }, rCookie)
    );
    expect(rOnline.status).toBe(403);

    // Rider CAN still go offline on closed branch cleanly
    const rOffline = await riderWorkspacePatchRoute(
      makeJsonReq('http://localhost/api/rider/workspace', 'PATCH', { availabilityStatus: 'offline' }, rCookie)
    );
    expect(rOffline.status).toBe(200);

    // Department edit / reactivation blocked while closed
    const deptEditClosed = await patchDeptRoute(
      makeJsonReq('http://localhost/api/manager/departments', 'PATCH', { id: deptBId, isActive: true, name: 'Renamed' }, ceoCookie)
    );
    expect(deptEditClosed.status).toBe(403);

    // Reopen Branch B
    await patchBranchDetailRoute(
      makeJsonReq(`http://localhost/api/manager/branches/${branchBId}`, 'PATCH', { action: 'reopen' }, ceoCookie),
      { params: Promise.resolve({ id: branchBId }) }
    );
  });

  it('M-12 & M-13: enforces allowCustomerOrders=false for logged-in users and blocks cross-branch quotes, folios, rooms & tables', async () => {
    const db = await getDb();

    // Disable customer self-orders on Branch A
    const pauseOrders = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${branchAId}`,
        'PATCH',
        { action: 'edit', settings: { allowCustomerOrders: false, allowReservations: true, allowDelivery: true } },
        ceoCookie
      ),
      { params: Promise.resolve({ id: branchAId }) }
    );
    expect(pauseOrders.status).toBe(200);

    // Authenticated customer portal order MUST be blocked (403)
    const custOrdBlocked = await customerOrderPostRoute(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: bizId,
          branchId: branchAId,
          orderType: 'pickup',
          paymentMethod: 'paystack',
          items: [{ productId: prodAId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(custOrdBlocked.status).toBe(403);

    // Authenticated QR guest order MUST also be blocked (403)
    const qrOrdBlocked = await publicQrOrderPostRoute(
      makeJsonReq(
        'http://localhost/api/public/qr/order',
        'POST',
        {
          qrToken: tableAQrToken,
          paymentMethod: 'cash',
          items: [{ productId: prodAId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(qrOrdBlocked.status).toBe(403);

    // Direct createAndRouteOrder with customerUserId === createdByUserId also rejected
    await expect(
      createAndRouteOrder(db, {
        businessId: bizId,
        branchId: branchAId,
        customerId,
        customerUserId,
        orderType: 'pickup',
        items: [{ productId: prodAId, quantity: 1 }],
        createdByUserId: customerUserId,
      })
    ).rejects.toThrow(/disabled/i);

    // Re-enable customer ordering
    await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${branchAId}`,
        'PATCH',
        { action: 'edit', settings: { allowCustomerOrders: true } },
        ceoCookie
      ),
      { params: Promise.resolve({ id: branchAId }) }
    );

    // Quote with Branch B delivery zone while requesting Branch A returns deliverable: false
    const badQuote = await calculateDeliveryQuote(db, {
      businessId: bizId,
      branchId: branchAId,
      zoneId: zoneBId,
      orderSubtotal: 10000,
    });
    expect(badQuote.deliverable).toBe(false);

    // Folio lookup / room / table branch mismatch rejected with FORBIDDEN_BRANCH
    const orderBRow = (await db.prepare(`SELECT folio_id FROM orders WHERE id = ?`).get(orderBId)) as { folio_id: string };
    await expect(
      getOrCreateCustomerFolio(db, {
        businessId: bizId,
        branchId: branchAId,
        folioId: orderBRow.folio_id,
        customerName: 'Sade Guest',
      })
    ).rejects.toThrow(/another branch/i);

    await expect(
      getOrCreateCustomerFolio(db, {
        businessId: bizId,
        branchId: branchAId,
        roomId: roomBId,
        customerName: 'Sade Guest',
      })
    ).rejects.toThrow(/another branch/i);

    await expect(
      getOrCreateCustomerFolio(db, {
        businessId: bizId,
        branchId: branchAId,
        tableId: tableBId,
        customerId,
        customerName: 'Sade Guest',
      })
    ).rejects.toThrow(/another branch/i);

    // Room-charge order at Branch A referencing checked-in Branch B room fails
    await createReservation(db, {
      businessId: bizId,
      branchId: branchBId,
      roomId: roomBId,
      customerId,
      guestName: 'Sade Guest',
      checkInDate: '2026-12-24',
      checkOutDate: '2026-12-27',
      immediateCheckIn: true,
    });
    await expect(
      createAndRouteOrder(db, {
        businessId: bizId,
        branchId: branchAId,
        customerId,
        customerName: 'Sade Guest',
        orderType: 'room_service',
        paymentChoice: 'charge_to_room',
        roomId: roomBId,
        items: [{ productId: prodAId, quantity: 1 }],
        createdByUserId: ceoUserId,
      })
    ).rejects.toThrow(/another branch|does not belong/i);
  });

  it('M-14 & M-15: scopes procurement overview/POs/suppliers and blocks NULL-rider takeover & cross-branch dispatch', async () => {
    const db = await getDb();
    const supId = newId('sup');
    await db
      .prepare(`INSERT INTO suppliers (id, business_id, name, phone) VALUES (?, ?, 'Abuja Wholesale Foods', '08022223333')`)
      .run(supId, bizId);

    const invBRes = await procurementPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/procurement',
        'POST',
        { kind: 'supplier_invoice', branchId: branchBId, supplierId: supId, subtotal: 45000 },
        gmCookie
      )
    );
    expect(invBRes.status).toBe(201);

    // Make prodBId low stock so it triggers Branch B reorder alert
    await db.prepare(`UPDATE products SET current_qty = 1, min_stock_level = 10 WHERE id = ?`).run(prodBId);

    const procA = await procurementGetRoute(
      makeJsonReq('http://localhost/api/manager/procurement', 'GET', undefined, bmACookie)
    );
    expect(procA.status).toBe(200);
    const procAJson = await procA.json();
    expect(JSON.stringify(procAJson.supplierBalances)).not.toContain('Abuja Wholesale Foods');
    expect(JSON.stringify(procAJson.reorderAlerts)).not.toContain('Abuja Suya');

    // Cross-branch product in purchase order rejected
    const badPo = await purchaseOrderPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/purchase-orders',
        'POST',
        { departmentId: deptAId, supplierId: supId, items: [{ productId: prodBId, quantity: 5, unitCost: 3000 }] },
        gmCookie
      )
    );
    expect(badPo.status).toBe(400);

    // NULL-branch rider cannot be taken over by restricted BM A
    const nullRiderId = newId('rdr');
    await db
      .prepare(
        `INSERT INTO riders (id, rider_ref, rider_type, business_id, branch_id, full_name, phone, account_status, is_approved)
         VALUES (?, ?, 'business_owned', ?, NULL, 'HQ Floater', '08033334444', 'active', 1)`
      )
      .run(nullRiderId, `RDR-${Date.now()}`, bizId);

    const takeoverRes = await patchRiderRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'PATCH',
        { riderId: nullRiderId, branchId: branchAId },
        bmACookie
      )
    );
    expect(takeoverRes.status).toBe(403);

    // Branch A manager cannot manually assign Branch B rider to Branch A delivery
    const crossAssign = await assignDeliveryRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/assign',
        'POST',
        { deliveryId: deliveryAId, riderId: riderBId },
        bmACookie
      )
    );
    expect(crossAssign.status).toBe(403);

    await expect(
      assignRiderToDelivery(db, {
        deliveryId: deliveryAId,
        businessId: bizId,
        riderId: riderBId,
      })
    ).rejects.toThrow(/another branch/i);
  });

  it('Delegation & Legacy Endpoints + UI Regression Contracts: supports delegatedBranchIds, logs cross_branch_attempt, and protects UI flows', async () => {
    const db = await getDb();

    // Grant BM A delegated permission for Branch B via employee PATCH (or create delegated accountant/BM)
    const delMgrRes = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ngozi Delegated Acc',
          email: 'ngozi.del@crescentbay.test',
          password: 'Password123!',
          role: 'branch_manager',
          branchId: branchAId,
          delegatedBranchIds: [branchBId],
          permissions: ['accountant.portal', 'pos.payments.collect', 'pos.refund.issue', 'loss_prevention.manage', 'reports.executive', 'pos.orders.view', 'shift.open_close'],
        },
        ceoCookie
      )
    );
    expect(delMgrRes.status).toBe(201);
    const delLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ngozi.del@crescentbay.test',
        password: 'Password123!',
      })
    );
    const delChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        delLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    const delCookie = delChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create Branch C (not delegated to Ngozi) for cross_branch_attempt alert check
    const cCreate = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        { name: 'Crescent PH', code: 'CBR-PHC', address: '1 GRA', city: 'Port Harcourt', country: 'Nigeria' },
        ceoCookie
      )
    );
    expect(cCreate.status).toBe(201);
    const branchCId = (await cCreate.json()).id;
    const dCRes = await createDeptRoute(
      makeJsonReq('http://localhost/api/manager/departments', 'POST', { branchId: branchCId, name: 'PH Bar', type: 'bar' }, ceoCookie)
    );
    expect(dCRes.status).toBe(201);
    const deptCId = (await dCRes.json()).id;

    // 1. Delegated access SUCCEEDS on Branch B across legacy endpoints
    const cashierBOk = await staffCashierGetRoute(
      makeJsonReq(`http://localhost/api/staff/cashier?departmentId=${deptBId}`, 'GET', undefined, delCookie)
    );
    expect(cashierBOk.status).toBe(200);

    const ordBRow = (await db.prepare(`SELECT folio_id FROM orders WHERE id = ?`).get(orderBId)) as { folio_id: string };
    const folioBOk = await accountantFolioGetRoute(
      makeJsonReq(`http://localhost/api/accountant/folios/${ordBRow.folio_id}`, 'GET', undefined, delCookie),
      { params: Promise.resolve({ id: ordBRow.folio_id }) }
    );
    expect(folioBOk.status).toBe(200);

    const payBRes = await accountantFolioPayRoute(
      makeJsonReq(
        `http://localhost/api/accountant/folios/${ordBRow.folio_id}/pay`,
        'POST',
        { payments: [{ method: 'cash', amount: 1000 }] },
        delCookie
      ),
      { params: Promise.resolve({ id: ordBRow.folio_id }) }
    );
    expect(payBRes.status).toBe(201);

    const orderPayBRes = await staffOrderPaymentRoute(
      makeJsonReq(
        `http://localhost/api/staff/orders/${orderBId}/payment`,
        'POST',
        { paymentType: 'payment', departmentId: deptBId, paymentMethod: 'cash', amount: 500 },
        delCookie
      ),
      { params: Promise.resolve({ id: orderBId }) }
    );
    expect(orderPayBRes.status).toBe(201);

    const refundBRes = await accountantFolioRefundRoute(
      makeJsonReq(
        `http://localhost/api/accountant/folios/${ordBRow.folio_id}/refund`,
        'POST',
        { paymentMethod: 'cash', amount: 100, reason: 'Delegated branch refund check' },
        delCookie
      ),
      { params: Promise.resolve({ id: ordBRow.folio_id }) }
    );
    expect(refundBRes.status).toBe(201);

    const subBId = newId('bts');
    await db
      .prepare(
        `INSERT INTO bank_transfer_submissions (id, submission_ref, business_id, branch_id, folio_id, expected_amount, transfer_reference, status)
         VALUES (?, ?, ?, ?, ?, 500, ?, 'awaiting_verification')`
      )
      .run(subBId, `BTS-${Date.now()}`, bizId, branchBId, ordBRow.folio_id, `TRF-${Date.now()}`);

    const transferRevOk = await accountantTransferReviewRoute(
      makeJsonReq('http://localhost/api/accountant/transfers/review', 'POST', { submissionId: subBId, action: 'reject', reviewNotes: 'Test' }, delCookie)
    );
    expect(transferRevOk.status).toBe(200);

    // 2. staff/workspace only lists authorized departments (A & B, NOT C) for Ngozi
    const wsRes = await staffWorkspaceRoute(
      makeJsonReq(`http://localhost/api/staff/workspace?departmentId=${deptBId}`, 'GET', undefined, delCookie)
    );
    expect(wsRes.status).toBe(200);
    const wsJson = await wsRes.json();
    const availDepts = (wsJson.availableDepartments || []) as Array<{ id: string }>;
    expect(availDepts.some((d) => d.id === deptCId)).toBe(false);

    // 3. Company-wide NULL loss prevention alert cannot be mutated by restricted manager
    const companyAlertId = newId('lpa');
    await db
      .prepare(
        `INSERT INTO loss_prevention_alerts (id, business_id, branch_id, alert_type, risk_level, explanation)
         VALUES (?, ?, NULL, 'system_anomaly', 'medium', 'Global alert')`
      )
      .run(companyAlertId, bizId);
    const lpaForbidden = await lossPreventionPatchRoute(
      makeJsonReq('http://localhost/api/manager/loss-prevention', 'PATCH', { alertId: companyAlertId, investigationStatus: 'resolved' }, delCookie)
    );
    expect(lpaForbidden.status).toBe(403);

    // 4. Denied non-delegated branch C access emits cross_branch_attempt security alert
    const alertsBefore = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'cross_branch_attempt'`)
      .get(bizId)) as { cnt: number };

    const cashierCDenied = await staffCashierGetRoute(
      makeJsonReq(`http://localhost/api/staff/cashier?departmentId=${deptCId}`, 'GET', undefined, delCookie)
    );
    expect(cashierCDenied.status).toBe(403);

    const alertsAfter = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'cross_branch_attempt'`)
      .get(bizId)) as { cnt: number };
    expect(alertsAfter.cnt).toBeGreaterThan(alertsBefore.cnt);

    // 5. Verify UI remediation contracts are intact in source components
    const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/manager/BranchManagementPanel.tsx'), 'utf8');
    expect(panelSrc).toContain('modalError');
    expect(panelSrc).toContain('Dependency Check Failed');
    expect(panelSrc).toContain("editingBranch?.status === 'active'");
    expect(panelSrc).toContain('formState.notes');

    const mgrSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/manager/page.tsx'), 'utf8');
    expect(mgrSrc).toContain('{nonArchivedBranches.map((b) => (');
    expect(mgrSrc).toContain('Could not update employee status.');
    expect(mgrSrc).toContain('Could not record operating expense.');

    const cartSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/customer/CartContext.tsx'), 'utf8');
    expect(cartSrc).toContain('business.branchId !== nextBusiness.branchId');

    const storeSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/b/[slug]/page.tsx'), 'utf8');
    expect(storeSrc).toContain('handleBranchChange');
    expect(storeSrc).toContain('clearCart()');
    expect(storeSrc).toContain('qrToken && !data.branchUnavailable');
  });

  it('Final Remediation Behavioral Regressions: covers alert rollback persistence, bank/cashier/guest-id/refund/menu/hr/rider enforcement, unavailable storefront isolation, and UI components', async () => {
    const db = await getDb();

    // Provision a Branch A scoped manager with explicit permissions so authorization checks reach target ownership guards
    const opsMgrEmail = 'ops.brancha@crescentbay.test';
    const opsMgrRes = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ops Manager Branch A',
          email: opsMgrEmail,
          password: 'Password123!',
          role: 'branch_manager',
          branchId: branchAId,
          permissions: [
            PERMISSIONS.BUSINESS_SETTINGS_MANAGE,
            PERMISSIONS.GUEST_ID_VIEW,
            PERMISSIONS.GUEST_ID_MANAGE,
            PERMISSIONS.CUSTOMERS_MANAGE,
            PERMISSIONS.PRODUCTS_CREATE,
            PERMISSIONS.STAFF_MANAGE,
            PERMISSIONS.POS_ORDERS_VIEW,
            PERMISSIONS.SHIFT_OPEN_CLOSE,
            PERMISSIONS.REPORTS_EXECUTIVE,
          ],
        },
        ceoCookie
      )
    );
    expect(opsMgrRes.status).toBe(201);
    const opsLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: opsMgrEmail,
        password: 'Password123!',
      })
    );
    const opsChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        opsLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    const opsCookie = opsChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // 1. HIGH: Denied cross-branch alert inside failing withTenantTransaction persists after caller rollback
    const alertsBefore = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'cross_branch_attempt'`)
      .get(bizId)) as { cnt: number };
    const rolledBackDeptId = newId('dept');
    await expect(
      withTenantTransaction(bizId, async (tx) => {
        await tx
          .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type) VALUES (?, ?, ?, 'Ephemeral Dept', 'bar')`)
          .run(rolledBackDeptId, bizId, branchAId);
        await assertBranchAccessOrAlert(
          {
            userId: bmAUserId,
            businessId: bizId,
            branchId: branchAId,
            delegatedBranchIds: [],
            role: 'branch_manager',
            portalType: 'staff',
            platformRole: null,
            departmentId: null,
            departmentType: null,
            departmentName: null,
            employeeId: null,
            customerId: null,
            riderId: null,
            riderType: null,
            fullName: 'BM A',
            email: 'bma@crescentbay.test',
            permissions: ['reports.executive'],
            sessionId: 'sess_rollback_test',
          },
          branchBId,
          'tx rollback persistence check',
          { tx }
        );
      })
    ).rejects.toThrow(/restricted to your assigned branch/i);

    const ghostDept = await db.prepare(`SELECT id FROM departments WHERE id = ?`).get(rolledBackDeptId);
    expect(ghostDept).toBeUndefined();
    const alertsAfter = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM loss_prevention_alerts WHERE business_id = ? AND alert_type = 'cross_branch_attempt'`)
      .get(bizId)) as { cnt: number };
    expect(alertsAfter.cnt).toBeGreaterThan(alertsBefore.cnt);

    // 2. HIGH: Manager payment settings enforces DB-stored bank account branch_id & NULL executive guard
    const acctBRes = await managerPaymentSettingsPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'PATCH',
        {
          action: 'add_bank_account',
          branchId: branchBId,
          bankName: 'Zenith Bank',
          accountName: 'Crescent Abuja Ops',
          accountNumber: '1011223344',
          purpose: 'operational',
        },
        ceoCookie
      )
    );
    expect(acctBRes.status).toBe(201);
    const acctBId = (await acctBRes.json()).id as string;

    const acctNullRes = await managerPaymentSettingsPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/payments/settings',
        'PATCH',
        {
          action: 'add_bank_account',
          bankName: 'GTBank HQ',
          accountName: 'Crescent Bay Global',
          accountNumber: '2099887766',
          purpose: 'main',
        },
        ceoCookie
      )
    );
    expect(acctNullRes.status).toBe(201);
    const acctNullId = (await acctNullRes.json()).id as string;

    for (const payload of [
      { action: 'edit_bank_account', id: acctBId, bankName: 'Tampered Bank' },
      { action: 'set_default_bank_account', id: acctBId },
      { action: 'verify_bank_account', id: acctBId, verified: true },
      { action: 'deactivate_bank_account', id: acctBId },
      { action: 'edit_bank_account', id: acctNullId, bankName: 'Tampered HQ' },
      { action: 'set_default_bank_account', id: acctNullId },
      { action: 'verify_bank_account', id: acctNullId, verified: true },
      { action: 'deactivate_bank_account', id: acctNullId },
    ]) {
      const denied = await managerPaymentSettingsPatchRoute(
        makeJsonReq('http://localhost/api/manager/payments/settings', 'PATCH', payload, opsCookie)
      );
      expect(denied.status).toBe(403);
    }

    const dbAcctB = (await db
      .prepare(`SELECT bank_name, verification_status, is_active FROM business_bank_accounts WHERE id = ?`)
      .get(acctBId)) as { bank_name: string; verification_status: string; is_active: number };
    expect(dbAcctB.bank_name).toBe('Zenith Bank');
    expect(dbAcctB.verification_status).toBe('verified');
    expect(dbAcctB.is_active).toBe(1);

    const dbAcctNull = (await db
      .prepare(`SELECT bank_name, is_active FROM business_bank_accounts WHERE id = ?`)
      .get(acctNullId)) as { bank_name: string; is_active: number };
    expect(dbAcctNull.bank_name).toBe('GTBank HQ');
    expect(dbAcctNull.is_active).toBe(1);

    // 3. HIGH: Cashier drawer expense & close reject cross-branch AND cross-department cashierSessionId
    const openBRes = await staffCashierPostRoute(
      makeJsonReq(
        'http://localhost/api/staff/cashier',
        'POST',
        { action: 'open', departmentId: deptBId, openingCash: 5000 },
        gmCookie
      )
    );
    expect(openBRes.status).toBe(201);
    const sessionBId = (await openBRes.json()).drawer.id as string;

    const deptA2Res = await createDeptRoute(
      makeJsonReq(
        'http://localhost/api/manager/departments',
        'POST',
        { branchId: branchAId, name: 'Lagos Lounge', type: 'bar' },
        ceoCookie
      )
    );
    expect(deptA2Res.status).toBe(201);
    const deptA2Id = (await deptA2Res.json()).id as string;
    const openA2Res = await staffCashierPostRoute(
      makeJsonReq(
        'http://localhost/api/staff/cashier',
        'POST',
        { action: 'open', departmentId: deptA2Id, openingCash: 2000 },
        gmCookie
      )
    );
    expect(openA2Res.status).toBe(201);
    const sessionA2Id = (await openA2Res.json()).drawer.id as string;

    for (const targetSessionId of [sessionBId, sessionA2Id]) {
      const expDenied = await staffCashierPostRoute(
        makeJsonReq(
          'http://localhost/api/staff/cashier',
          'POST',
          {
            action: 'expense',
            departmentId: deptAId,
            cashierSessionId: targetSessionId,
            category: 'Payout',
            description: 'Unauthorized drawer hit',
            amount: 500,
          },
          opsCookie
        )
      );
      expect(expDenied.status).toBe(403);

      const closeDenied = await staffCashierPostRoute(
        makeJsonReq(
          'http://localhost/api/staff/cashier',
          'POST',
          {
            action: 'close',
            departmentId: deptAId,
            cashierSessionId: targetSessionId,
            actualCash: 0,
          },
          opsCookie
        )
      );
      expect(closeDenied.status).toBe(403);
    }
    const stillOpenB = (await db.prepare(`SELECT status FROM cashier_sessions WHERE id = ?`).get(sessionBId)) as {
      status: string;
    };
    const stillOpenA2 = (await db.prepare(`SELECT status FROM cashier_sessions WHERE id = ?`).get(sessionA2Id)) as {
      status: string;
    };
    expect(stillOpenB.status).toBe('open');
    expect(stillOpenA2.status).toBe('open');

    // 4. HIGH: Unavailable branch storefront returns zero menu/rooms/categories + empty evaluateMenuForBusiness
    const bizSlugRow = (await db.prepare(`SELECT slug FROM businesses WHERE id = ?`).get(bizId)) as { slug: string };
    const closedBranchCreate = await createBranchRoute(
      makeJsonReq(
        'http://localhost/api/manager/branches',
        'POST',
        { name: 'Crescent Temp Closed', code: 'CBR-TMP', address: '9 Closed Rd', city: 'Ibadan', country: 'Nigeria' },
        ceoCookie
      )
    );
    expect(closedBranchCreate.status).toBe(201);
    const closedBranchId = (await closedBranchCreate.json()).id as string;
    const tempCloseRes = await patchBranchDetailRoute(
      makeJsonReq(
        `http://localhost/api/manager/branches/${closedBranchId}`,
        'PATCH',
        { action: 'temporarily_close', reason: 'Maintenance shutdown' },
        ceoCookie
      ),
      { params: Promise.resolve({ id: closedBranchId }) }
    );
    expect(tempCloseRes.status).toBe(200);

    for (const badBranchParam of [closedBranchId, 'br_missing_does_not_exist']) {
      const storeRes = await publicBusinessGetRoute(
        makeJsonReq(`http://localhost/api/public/businesses/${bizSlugRow.slug}?branchId=${badBranchParam}`, 'GET'),
        { params: Promise.resolve({ slug: bizSlugRow.slug }) }
      );
      expect(storeRes.status).toBe(200);
      const storeJson = await storeRes.json();
      expect(storeJson.branchUnavailable).toBe(true);
      expect(storeJson.activeBranchId).toBeNull();
      expect(storeJson.departments).toEqual([]);
      expect(storeJson.rooms).toEqual([]);
      expect(storeJson.productCategories).toEqual([]);
      expect(storeJson.tables).toEqual([]);
      expect(storeJson.menuItems).toEqual([]);
    }

    const emptyEval1 = await evaluateMenuForBusiness(db, { businessId: bizId, branchId: '' });
    const emptyEval2 = await evaluateMenuForBusiness(db, { businessId: bizId, branchIds: [] });
    expect(emptyEval1.items).toEqual([]);
    expect(emptyEval2.allEvaluatedItems).toEqual([]);

    // 5. MEDIUM: Department-scoped refund without folioChargeId blocked on multi-dept / room folios
    const refundStaffEmail = 'dept.refund@crescentbay.test';
    const refundStaffRes = await createEmployeeRoute(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Dept A Refund Waiter',
          email: refundStaffEmail,
          password: 'Password123!',
          role: 'waiter',
          branchId: branchAId,
          departmentId: deptAId,
          permissions: ['pos.orders.view', 'pos.refund.issue', 'pos.payments.collect'],
        },
        ceoCookie
      )
    );
    expect(refundStaffRes.status).toBe(201);
    const refundLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: refundStaffEmail,
        password: 'Password123!',
      })
    );
    const refundChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        refundLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    const refundStaffCookie = refundChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const mixedFolioId = newId('fol');
    const ownChargeId = newId('chg');
    const otherChargeId = newId('chg');
    await db
      .prepare(
        `INSERT INTO customer_folios (id, folio_ref, business_id, branch_id, customer_id, customer_name, folio_type, status, total_charges, balance_due)
         VALUES (?, ?, ?, ?, ?, 'Mixed Folio Guest', 'walk_in_bill', 'open', 3000, 3000)`
      )
      .run(mixedFolioId, `FOL-MIX-${Date.now()}`, bizId, branchAId, customerId);
    await db
      .prepare(
        `INSERT INTO folio_charges (id, charge_ref, business_id, branch_id, folio_id, department_id, department_name, source_type, source_id, description, quantity, unit_price, total_amount, amount_paid, payment_status)
         VALUES (?, ?, ?, ?, ?, ?, 'VI Kitchen', 'manual_service', ?, 'Own Dept Dish', 1, 1500, 1500, 0, 'unpaid')`
      )
      .run(ownChargeId, `CHG-OWN-${Date.now()}`, bizId, branchAId, mixedFolioId, deptAId, newId('srv'));
    await db
      .prepare(
        `INSERT INTO folio_charges (id, charge_ref, business_id, branch_id, folio_id, department_id, department_name, source_type, source_id, description, quantity, unit_price, total_amount, amount_paid, payment_status)
         VALUES (?, ?, ?, ?, ?, ?, 'Lagos Lounge', 'manual_service', ?, 'Other Dept Drink', 1, 1500, 1500, 0, 'unpaid')`
      )
      .run(otherChargeId, `CHG-OTH-${Date.now()}`, bizId, branchAId, mixedFolioId, deptA2Id, newId('srv'));

    const payMixedRes = await accountantFolioPayRoute(
      makeJsonReq(
        `http://localhost/api/accountant/folios/${mixedFolioId}/pay`,
        'POST',
        { payments: [{ method: 'cash', amount: 3000 }] },
        gmCookie
      ),
      { params: Promise.resolve({ id: mixedFolioId }) }
    );
    expect(payMixedRes.status).toBe(201);

    const unscopedMixedRefund = await accountantFolioRefundRoute(
      makeJsonReq(
        `http://localhost/api/accountant/folios/${mixedFolioId}/refund`,
        'POST',
        { amount: 500, paymentMethod: 'cash', reason: 'Unscoped multi-dept refund attempt' },
        refundStaffCookie
      ),
      { params: Promise.resolve({ id: mixedFolioId }) }
    );
    expect(unscopedMixedRefund.status).toBe(403);

    const scopedOwnRefund = await accountantFolioRefundRoute(
      makeJsonReq(
        `http://localhost/api/accountant/folios/${mixedFolioId}/refund`,
        'POST',
        { amount: 500, folioChargeId: ownChargeId, paymentMethod: 'cash', reason: 'Scoped own charge refund' },
        refundStaffCookie
      ),
      { params: Promise.resolve({ id: mixedFolioId }) }
    );
    expect(scopedOwnRefund.status).toBe(201);

    // 6. MEDIUM: guest-id/[registrationId] with unassigned branch (reservation_id IS NULL) requires executive authority
    const nullGuestRegId = newId('greg');
    await db
      .prepare(
        `INSERT INTO guest_registrations (id, business_id, reservation_id, full_name, phone, phone_normalized, id_type, id_number_masked)
         VALUES (?, ?, NULL, 'Corporate Unassigned Guest', '+2348099988877', '2348099988877', 'nin', '****8877')`
      )
      .run(nullGuestRegId, bizId);

    const guestGetDenied = await guestIdGetRoute(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${nullGuestRegId}`, 'GET', undefined, opsCookie),
      { params: Promise.resolve({ registrationId: nullGuestRegId }) }
    );
    expect(guestGetDenied.status).toBe(403);

    const guestPatchDenied = await guestIdPatchRoute(
      makeJsonReq(
        `http://localhost/api/staff/reception/guest-id/${nullGuestRegId}`,
        'PATCH',
        { verificationStatus: 'flagged' },
        opsCookie
      ),
      { params: Promise.resolve({ registrationId: nullGuestRegId }) }
    );
    expect(guestPatchDenied.status).toBe(403);

    const guestDeleteDenied = await guestIdDeleteRoute(
      makeJsonReq(
        `http://localhost/api/staff/reception/guest-id/${nullGuestRegId}`,
        'DELETE',
        { reason: 'Unauthorized purge' },
        opsCookie
      ),
      { params: Promise.resolve({ registrationId: nullGuestRegId }) }
    );
    expect(guestDeleteDenied.status).toBe(403);

    const guestGetCeoOk = await guestIdGetRoute(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${nullGuestRegId}`, 'GET', undefined, ceoCookie),
      { params: Promise.resolve({ registrationId: nullGuestRegId }) }
    );
    expect(guestGetCeoOk.status).toBe(200);

    // 7. MEDIUM: menu/hr/riders fixes
    await db
      .prepare(
        `INSERT INTO menu_publish_logs (id, business_id, branch_id, local_date, timezone, published_items_count, status)
         VALUES (?, ?, ?, '2026-12-24', 'Africa/Lagos', 5, 'published')`
      )
      .run(newId('mpl'), bizId, branchBId);
    const menuGetBmA = await managerMenuGetRoute(
      makeJsonReq('http://localhost/api/manager/menu', 'GET', undefined, opsCookie)
    );
    expect(menuGetBmA.status).toBe(200);
    const menuJsonBmA = await menuGetBmA.json();
    expect(
      (menuJsonBmA.publishLogs as Array<{ branch_id: string }>).some((l) => l.branch_id === branchBId)
    ).toBe(false);

    const copyCompanyTemplateDenied = await managerMenuPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        { action: 'copy_week_to_branch', targetBranchId: branchAId },
        opsCookie
      )
    );
    expect(copyCompanyTemplateDenied.status).toBe(403);

    const saveMealPeriodDenied = await managerMenuPostRoute(
      makeJsonReq(
        'http://localhost/api/manager/menu',
        'POST',
        { action: 'save_meal_period', periodKey: 'breakfast', name: 'Hacked Breakfast' },
        opsCookie
      )
    );
    expect(saveMealPeriodDenied.status).toBe(403);

    const payrollId = newId('prn');
    await db
      .prepare(
        `INSERT INTO payroll_runs (id, payroll_ref, business_id, branch_id, period_label, period_start, period_end, status)
         VALUES (?, ?, ?, ?, 'Dec 2026', '2026-12-01', '2026-12-31', 'draft')`
      )
      .run(payrollId, `PRN-${Date.now()}`, bizId, branchAId);
    const badPayrollStatus = await managerHrPatchRoute(
      makeJsonReq(
        'http://localhost/api/manager/hr',
        'PATCH',
        { action: 'approve_payroll', payrollId, status: 'invalid_state' },
        ceoCookie
      )
    );
    expect(badPayrollStatus.status).toBe(400);

    const riderNoBranch = await createRiderRoute(
      makeJsonReq(
        'http://localhost/api/manager/delivery/riders',
        'POST',
        { fullName: 'No Branch Rider', phone: '+2348055566677', vehicleType: 'bike' },
        gmCookie
      )
    );
    expect(riderNoBranch.status).toBe(400);

    // 8. LOW/MEDIUM UI Behavioral Rendering: BranchReopenLimitWarning & CartConflictModal
    const downgradeWarnHtml = renderToStaticMarkup(
      React.createElement(BranchReopenLimitWarning, {
        overview: {
          activeBranches: 2,
          occupiedSlots: 4,
          maxBranches: 3,
          planName: 'Essential',
        },
      })
    );
    expect(downgradeWarnHtml).toContain('Occupied branch slots (4/3) exceed your Essential plan limit');

    const conflict = buildPendingCartConflict(
      {
        businessId: bizId,
        businessSlug: bizSlugRow.slug,
        businessName: 'Crescent Bay Resorts',
        branchId: branchAId,
        branchName: 'Victoria Island',
        currency: 'NGN',
        taxRate: 0,
        serviceChargeRate: 0,
        supportsDelivery: true,
        deliveryFee: 1000,
      },
      [
        {
          product: {
            id: prodAId,
            name: 'Jollof Rice',
            selling_price: 5000,
            unit: 'plate',
            department_id: deptAId,
            department_name: 'VI Kitchen',
            department_type: 'kitchen',
          },
          quantity: 1,
          servingUnit: 'plate',
        },
      ],
      {
        businessId: bizId,
        businessSlug: bizSlugRow.slug,
        businessName: 'Crescent Bay Resorts',
        branchId: branchBId,
        branchName: 'Abuja',
        currency: 'NGN',
        taxRate: 0,
        serviceChargeRate: 0,
        supportsDelivery: true,
        deliveryFee: 1000,
      },
      [
        {
          product: {
            id: prodBId,
            name: 'Suya Platter',
            selling_price: 6000,
            unit: 'plate',
            department_id: deptBId,
            department_name: 'Abuja Kitchen',
            department_type: 'kitchen',
          },
          quantity: 1,
        },
      ]
    );
    expect(conflict?.isSameBusinessBranchSwitch).toBe(true);
    const conflictModalHtml = renderToStaticMarkup(
      React.createElement(CartConflictModal, {
        conflict: conflict!,
        onCancel: () => {},
        onConfirm: () => {},
      })
    );
    expect(conflictModalHtml).toContain('Switch branch cart?');
    expect(conflictModalHtml).toContain('Orders cannot mix items from different branch locations.');
    expect(conflictModalHtml).toContain('Crescent Bay Resorts — Abuja');
  });
});
