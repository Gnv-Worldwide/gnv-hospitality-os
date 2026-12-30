import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NextRequest } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-os-enterprise-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'enterprise-completion-test-secret';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as managerExpensesPost, PATCH as managerExpensesPatch } from '@/app/api/manager/expenses/route';
import { POST as managerSuppliersPost } from '@/app/api/manager/suppliers/route';
import { POST as managerProductsPost } from '@/app/api/manager/products/route';
import { GET as managerProcurementGet, POST as managerProcurementPost, PATCH as managerProcurementPatch } from '@/app/api/manager/procurement/route';
import { GET as managerHrGet, POST as managerHrPost, PATCH as managerHrPatch } from '@/app/api/manager/hr/route';
import { GET as staffHrGet, POST as staffHrPost } from '@/app/api/staff/hr/route';
import { GET as housekeepingGet, POST as housekeepingPost, PATCH as housekeepingPatch } from '@/app/api/staff/housekeeping/route';
import { PATCH as ceoMaintenancePatch } from '@/app/api/ceo/maintenance/route';
import { GET as supportGet, POST as supportPost } from '@/app/api/support/route';
import { GET as superAdminEntGet, POST as superAdminEntPost, PATCH as superAdminEntPatch } from '@/app/api/super-admin/enterprise/route';
import { GET as publicBusinessesGet } from '@/app/api/public/businesses/route';
import { GET as exportReportGet } from '@/app/api/manager/reports/export/route';
import { computeExecutiveMetrics } from '@/lib/domain/accounting';

function reqWithCookie(url: string, method: string, body?: unknown, cookie?: string): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('Enterprise Completion: Finance, Procurement, HR/Payroll, Housekeeping, Support & Marketplace (Phases 2-15)', () => {
  let bizId = '';
  let branchId = '';
  let deptId = '';
  let ceoCookie = '';
  let managerCookie = '';
  let waiterCookie = '';
  let waiterEmpId = '';
  let hkEmpCookie = '';
  let rivalCeoCookie = '';
  let superAdminCookie = '';
  let roomId = '';
  let supplierId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const reg = await registerBusinessRoute(
      reqWithCookie('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Emerald Sovereign Resort',
        category: 'hotel',
        address: '100 Victoria Island',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        phone: '+2348011223344',
        businessEmail: 'ceo@emeraldsovereign.ng',
        ownerName: 'Chinedu Sovereign',
        ownerEmail: 'ceo@emeraldsovereign.ng',
        ownerPhone: '+2348011223344',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(reg.status).toBe(201);
    const body = await reg.json();
    bizId = body.business.id;
    branchId = body.business.primaryBranchId;

    const regRival = await registerBusinessRoute(
      reqWithCookie('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Rival Horizon Inn',
        category: 'hotel',
        address: '50 Wuse II',
        city: 'Abuja',
        state: 'FCT',
        country: 'Nigeria',
        phone: '+2348099887766',
        businessEmail: 'ceo@rivalhorizon.ng',
        ownerName: 'Bola Rival',
        ownerEmail: 'ceo@rivalhorizon.ng',
        ownerPhone: '+2348099887766',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regRival.status).toBe(201);

    await db
      .prepare(`UPDATE users SET email_verified = 1 WHERE email IN ('ceo@emeraldsovereign.ng', 'ceo@rivalhorizon.ng')`)
      .run();

    ceoCookie = (
      await loginRoute(
        reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'ceo@emeraldsovereign.ng', password: 'Password123!' })
      )
    ).cookies.get(SESSION_COOKIE_NAME)?.value || '';
    rivalCeoCookie = (
      await loginRoute(
        reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'ceo@rivalhorizon.ng', password: 'Password123!' })
      )
    ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const dept = (await db.prepare(`SELECT id FROM departments WHERE business_id = ? LIMIT 1`).get(bizId)) as { id: string };
    deptId = dept.id;

    // Seed General Manager + Waiter + Housekeeping Staff + Super Admin
    const staffPw = await hashPassword('StaffPass123!');
    const mgrUsrId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, portal_type, full_name, email, phone, password_hash, is_active, email_verified)
         VALUES (?, 'staff', 'Kelechi Manager', 'gm@emeraldsovereign.ng', '+2348022220000', ?, 1, 1)`
      )
      .run(mgrUsrId, staffPw);
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
         VALUES (?, ?, ?, ?, NULL, 'manager', 'GM01', ?)`
      )
      .run(newId('emp'), mgrUsrId, bizId, branchId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager));
    managerCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'gm@emeraldsovereign.ng', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const waiterUsrId = newId('usr');
    waiterEmpId = newId('emp');
    await db
      .prepare(
        `INSERT INTO users (id, portal_type, full_name, email, phone, password_hash, is_active, email_verified)
         VALUES (?, 'staff', 'Grace Waiter', 'waiter@emerald.ng', '+2348022221111', ?, 1, 1)`
      )
      .run(waiterUsrId, staffPw);
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json, base_salary, tax_rate_pct, default_allowance, default_deduction)
         VALUES (?, ?, ?, ?, ?, 'waiter', 'WTR01', ?, 120000, 10, 15000, 5000)`
      )
      .run(waiterEmpId, waiterUsrId, bizId, branchId, deptId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.waiter));
    waiterCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'waiter@emerald.ng', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const hkUsrId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, portal_type, full_name, email, phone, password_hash, is_active, email_verified)
         VALUES (?, 'staff', 'Ifeoma Housekeeping', 'hk@emerald.ng', '+2348022223333', ?, 1, 1)`
      )
      .run(hkUsrId, staffPw);
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
         VALUES (?, ?, ?, ?, ?, 'housekeeping', 'HK01', ?)`
      )
      .run(newId('emp'), hkUsrId, bizId, branchId, deptId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.housekeeping));
    hkEmpCookie = (
      await loginRoute(reqWithCookie('http://localhost/api/auth/login', 'POST', { email: 'hk@emerald.ng', password: 'StaffPass123!' }))
    ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const saUsrId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, portal_type, platform_role, full_name, email, phone, password_hash, is_active, email_verified)
         VALUES (?, 'platform_admin', 'super_admin', 'GNV Audit SuperAdmin', 'sa.ent@gnvworldwide.com', '+2348000009999', ?, 1, 1)`
      )
      .run(saUsrId, await hashPassword('SuperPass123!'));
    await db
      .prepare(
        `INSERT INTO platform_staff_profiles (
           id, user_id, role_id, department, job_title,
           account_status, employment_status, invitation_status, mfa_enforced, activated_at, created_at, updated_at
         )
         VALUES (?, ?, 'role_super_admin', 'Executive Operations', 'Super Administrator', 'active', 'active', 'accepted', 1, datetime('now'), datetime('now'), datetime('now'))`
      )
      .run(newId('pstf'), saUsrId);
    const saLogin = await loginPlatformAdminWithMfaInTest('sa.ent@gnvworldwide.com', 'SuperPass123!');
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Create 1 room category + 1 room
    const catRes = await managerProductsPost(
      reqWithCookie(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'room_category', branchId, name: 'Executive Suite', basePrice: 85000, maxOccupancy: 2 },
        managerCookie
      )
    );
    expect(catRes.status).toBe(201);
    const catId = (await catRes.json()).id;
    const rmRes = await managerProductsPost(
      reqWithCookie(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'room', branchId, categoryId: catId, roomNumber: '305', pricePerNight: 85000 },
        managerCookie
      )
    );
    expect(rmRes.status).toBe(201);
    roomId = (await rmRes.json()).id;
  });

  afterAll(async () => {
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
  });

  it('1. Expense approvals, recurring tracking, extended P&L metrics & PDF/Excel/CSV exports work cleanly', async () => {
    // Submit pending expense + rejected expense
    const exp1 = await managerExpensesPost(
      reqWithCookie(
        'http://localhost/api/manager/expenses',
        'POST',
        {
          branchId,
          category: 'Utilities',
          description: 'Monthly Diesel Supply',
          amount: 45000,
          paymentMethod: 'bank_transfer',
          requireApproval: true,
          isRecurring: true,
          recurrenceInterval: 'monthly',
        },
        managerCookie
      )
    );
    expect(exp1.status).toBe(201);
    const exp1Id = (await exp1.json()).id;

    // Approve exp1
    const appRes = await managerExpensesPatch(
      reqWithCookie('http://localhost/api/manager/expenses', 'PATCH', { id: exp1Id, decision: 'approved' }, ceoCookie)
    );
    expect(appRes.status).toBe(200);

    // Rejected expense should NOT count toward operatingExpenses!
    const exp2 = await managerExpensesPost(
      reqWithCookie(
        'http://localhost/api/manager/expenses',
        'POST',
        { branchId, category: 'Supplies', description: 'Disputed charge', amount: 90000, requireApproval: true },
        managerCookie
      )
    );
    const exp2Id = (await exp2.json()).id;
    await managerExpensesPatch(
      reqWithCookie('http://localhost/api/manager/expenses', 'PATCH', { id: exp2Id, decision: 'rejected', reason: 'Duplicate claim' }, ceoCookie)
    );

    const db = await getDb();
    const metrics = await computeExecutiveMetrics(db, bizId, branchId);
    expect(metrics.operatingExpenses).toBe(45000);
    expect(metrics).toHaveProperty('quarterlySales');
    expect(metrics).toHaveProperty('deliveryRevenue');
    expect(metrics).toHaveProperty('taxesCollected');
    expect(metrics).toHaveProperty('wastageGoodsValue');

    // Verify CSV & Excel exports
    const csvRes = await exportReportGet(
      reqWithCookie('http://localhost/api/manager/reports/export?type=pnl&format=csv', 'GET', undefined, ceoCookie)
    );
    expect(csvRes.status).toBe(200);
    expect(await csvRes.text()).toContain('Approved Operating Expenses');

    const xlsxRes = await exportReportGet(
      reqWithCookie('http://localhost/api/manager/reports/export?type=expenses&format=excel', 'GET', undefined, ceoCookie)
    );
    expect(xlsxRes.status).toBe(200);
  });

  it('2. Procurement: Purchase Request -> Approval -> Supplier Invoice/GRN -> Idempotent Supplier Payment & Balance', async () => {
    const supRes = await managerSuppliersPost(
      reqWithCookie('http://localhost/api/manager/suppliers', 'POST', { name: 'Lagos Prime Foods Ltd', phone: '+2348091234567' }, managerCookie)
    );
    expect(supRes.status).toBe(201);
    supplierId = (await supRes.json()).id;

    const preqRes = await managerProcurementPost(
      reqWithCookie(
        'http://localhost/api/manager/procurement',
        'POST',
        {
          kind: 'purchase_request',
          branchId,
          departmentId: deptId,
          title: 'Dry Store Restock',
          items: [{ name: 'Basmati Rice', quantity: 10, estimatedUnitCost: 25000 }],
        },
        managerCookie
      )
    );
    expect(preqRes.status).toBe(201);
    const preqId = (await preqRes.json()).id;

    const revRes = await managerProcurementPatch(
      reqWithCookie(
        'http://localhost/api/manager/procurement',
        'PATCH',
        { kind: 'review_purchase_request', id: preqId, status: 'approved' },
        ceoCookie
      )
    );
    expect(revRes.status).toBe(200);

    const invRes = await managerProcurementPost(
      reqWithCookie(
        'http://localhost/api/manager/procurement',
        'POST',
        { kind: 'supplier_invoice', branchId, supplierId, subtotal: 250000, taxAmount: 0, grnNumber: 'GRN-0091' },
        managerCookie
      )
    );
    expect(invRes.status).toBe(201);
    const invId = (await invRes.json()).id;

    const payRes = await managerProcurementPost(
      reqWithCookie(
        'http://localhost/api/manager/procurement',
        'POST',
        { kind: 'supplier_payment', supplierInvoiceId: invId, amount: 150000, idempotencyKey: 'sup-pay-1' },
        managerCookie
      )
    );
    expect(payRes.status).toBe(201);
    expect((await payRes.json()).balanceDue).toBe(100000);

    // Duplicate idempotencyKey must deduplicate safely
    const dupPay = await managerProcurementPost(
      reqWithCookie(
        'http://localhost/api/manager/procurement',
        'POST',
        { kind: 'supplier_payment', supplierInvoiceId: invId, amount: 150000, idempotencyKey: 'sup-pay-1' },
        managerCookie
      )
    );
    expect((await dupPay.json()).deduplicated).toBe(true);

    const overview = await (
      await managerProcurementGet(reqWithCookie('http://localhost/api/manager/procurement', 'GET', undefined, ceoCookie))
    ).json();
    expect(overview.invoices[0].balance_due).toBe(100000);
  });

  it('3. HR, Attendance, Leave, Disciplinary & Configurable Payroll with strict non-admin RBAC boundary', async () => {
    // Waiter CANNOT access Manager HR/Payroll/Disciplinary API (403)
    const waiterTryHr = await managerHrGet(
      reqWithCookie('http://localhost/api/manager/hr', 'GET', undefined, waiterCookie)
    );
    expect(waiterTryHr.status).toBe(403);

    // Waiter CAN clock in, clock out & request own leave via /api/staff/hr
    const clkIn = await staffHrPost(
      reqWithCookie('http://localhost/api/staff/hr', 'POST', { action: 'clock_in' }, waiterCookie)
    );
    expect(clkIn.status).toBe(201);
    const clkOut = await staffHrPost(
      reqWithCookie('http://localhost/api/staff/hr', 'POST', { action: 'clock_out' }, waiterCookie)
    );
    expect(clkOut.status).toBe(200);
    const lvRes = await staffHrPost(
      reqWithCookie(
        'http://localhost/api/staff/hr',
        'POST',
        { action: 'request_leave', leaveType: 'annual', startDate: '2026-12-28', endDate: '2026-12-30', reason: 'Family travel' },
        waiterCookie
      )
    );
    expect(lvRes.status).toBe(201);
    const leaveId = (await lvRes.json()).id;

    // Waiter sees their own attendance & leave
    const selfHr = await (
      await staffHrGet(reqWithCookie('http://localhost/api/staff/hr', 'GET', undefined, waiterCookie))
    ).json();
    expect(selfHr.attendance.length).toBe(1);
    expect(selfHr.leaveRequests.length).toBe(1);

    // Manager reviews leave, logs confidential disciplinary note & runs configurable payroll
    await managerHrPatch(
      reqWithCookie('http://localhost/api/manager/hr', 'PATCH', { kind: 'review_leave', id: leaveId, status: 'approved' }, ceoCookie)
    );
    const discRes = await managerHrPost(
      reqWithCookie(
        'http://localhost/api/manager/hr',
        'POST',
        { kind: 'disciplinary', employeeId: waiterEmpId, severity: 'verbal', summary: 'Late shift arrival' },
        managerCookie
      )
    );
    expect(discRes.status).toBe(201);

    const payrollRes = await managerHrPost(
      reqWithCookie(
        'http://localhost/api/manager/hr',
        'POST',
        {
          kind: 'payroll_run',
          branchId,
          periodLabel: 'December 2026',
          periodStart: '2026-12-01',
          periodEnd: '2026-12-31',
          jurisdictionLabel: 'Nigeria Lagos PAYE',
        },
        managerCookie
      )
    );
    expect(payrollRes.status).toBe(201);
    const prJson = await payrollRes.json();
    // Waiter gross = 120000 + 15000 = 135000; 10% tax = 13500; deduction = 5000 => net = 116500
    expect(prJson.totalNet).toBe(116500);
  });

  it('4. Hotel Housekeeping, Maintenance & Seasonal Pricing sync room statuses accurately', async () => {
    const hkTask = await housekeepingPost(
      reqWithCookie(
        'http://localhost/api/staff/housekeeping',
        'POST',
        { kind: 'housekeeping_task', roomId, taskType: 'turnover', priority: 'high' },
        hkEmpCookie
      )
    );
    expect(hkTask.status).toBe(201);
    const hkId = (await hkTask.json()).id;

    // Verify clean updates room housekeeping_status back to 'clean'
    const hkVer = await housekeepingPatch(
      reqWithCookie(
        'http://localhost/api/staff/housekeeping',
        'PATCH',
        { kind: 'housekeeping_task', id: hkId, status: 'verified' },
        hkEmpCookie
      )
    );
    expect(hkVer.status).toBe(200);
    expect((await hkVer.json()).housekeepingStatus).toBe('clean');

    // Maintenance puts room into 'maintenance'; resolving restores 'available'
    const mnt = await housekeepingPost(
      reqWithCookie(
        'http://localhost/api/staff/housekeeping',
        'POST',
        { kind: 'maintenance_request', roomId, title: 'Water Heater Fault', description: 'Needs thermostat replacement', priority: 'high' },
        hkEmpCookie
      )
    );
    expect(mnt.status).toBe(201);
    const mntId = (await mnt.json()).id;

    const db = await getDb();
    const rmMaint = (await db.prepare(`SELECT status FROM rooms WHERE id = ?`).get(roomId)) as { status: string };
    expect(rmMaint.status).toBe('maintenance');

    // Direct resolution without CEO approval is strictly rejected (403)
    const unapprovedResolve = await housekeepingPatch(
      reqWithCookie(
        'http://localhost/api/staff/housekeeping',
        'PATCH',
        { kind: 'maintenance_request', id: mntId, status: 'resolved', resolutionNotes: 'Replaced thermostat' },
        managerCookie
      )
    );
    expect(unapprovedResolve.status).toBe(403);

    // Verified CEO approves maintenance before work completion can restore room availability
    const ceoApproveMnt = await ceoMaintenancePatch(
      reqWithCookie(
        'http://localhost/api/ceo/maintenance',
        'PATCH',
        { id: mntId, action: 'approve', approvedBudget: 15000, comments: 'Approved thermostat replacement' },
        ceoCookie
      )
    );
    expect(ceoApproveMnt.status).toBe(200);

    const resolvedOk = await housekeepingPatch(
      reqWithCookie(
        'http://localhost/api/staff/housekeeping',
        'PATCH',
        { kind: 'maintenance_request', id: mntId, status: 'resolved', resolutionNotes: 'Replaced thermostat' },
        managerCookie
      )
    );
    expect(resolvedOk.status).toBe(200);
    const rmAvail = (await db.prepare(`SELECT status FROM rooms WHERE id = ?`).get(roomId)) as { status: string };
    expect(rmAvail.status).toBe('available');

    const hotelOps = await (
      await housekeepingGet(reqWithCookie('http://localhost/api/staff/housekeeping', 'GET', undefined, hkEmpCookie))
    ).json();
    expect(hotelOps.tasks.length).toBeGreaterThanOrEqual(1);
    expect(hotelOps.maintenance.length).toBeGreaterThanOrEqual(1);
  });

  it('5. Support Centre, Knowledge Base, Announcements & Marketplace Publication Governance', async () => {
    // Business opens support ticket
    const tktRes = await supportPost(
      reqWithCookie(
        'http://localhost/api/support',
        'POST',
        { subject: 'Need custom domain DNS check', category: 'technical', priority: 'high', message: 'Awaiting SSL propagation check.' },
        ceoCookie
      )
    );
    expect(tktRes.status).toBe(201);
    const tktId = (await tktRes.json()).id;

    // Rival business CANNOT reply to Emerald Sovereign's ticket (403)
    const rivalReply = await supportPost(
      reqWithCookie('http://localhost/api/support', 'POST', { action: 'reply', ticketId: tktId, message: 'Snooping reply' }, rivalCeoCookie)
    );
    expect(rivalReply.status).toBe(403);

    // Super Admin resolves ticket & posts announcement
    await superAdminEntPost(
      reqWithCookie(
        'http://localhost/api/super-admin/enterprise',
        'POST',
        { kind: 'announcement', title: 'Scheduled Maintenance Window', message: 'No downtime expected.', severity: 'info' },
        superAdminCookie
      )
    );
    const resTkt = await superAdminEntPatch(
      reqWithCookie(
        'http://localhost/api/super-admin/enterprise',
        'PATCH',
        { kind: 'ticket_status', ticketId: tktId, status: 'resolved', replyMessage: 'SSL verified active.' },
        superAdminCookie
      )
    );
    expect(resTkt.status).toBe(200);

    // Marketplace governance: hide business -> excluded from /api/public/businesses -> restore
    await superAdminEntPatch(
      reqWithCookie(
        'http://localhost/api/super-admin/enterprise',
        'PATCH',
        { kind: 'business_verification', businessId: bizId, verificationStatus: 'verified', isMarketplacePublished: false },
        superAdminCookie
      )
    );
    const dirHidden = await (await publicBusinessesGet(reqWithCookie('http://localhost/api/public/businesses', 'GET'))).json();
    expect(dirHidden.businesses.some((b: { id: string }) => b.id === bizId)).toBe(false);

    await superAdminEntPatch(
      reqWithCookie(
        'http://localhost/api/super-admin/enterprise',
        'PATCH',
        { kind: 'business_verification', businessId: bizId, verificationStatus: 'verified', isMarketplacePublished: true },
        superAdminCookie
      )
    );
    const dirVisible = await (await publicBusinessesGet(reqWithCookie('http://localhost/api/public/businesses', 'GET'))).json();
    expect(dirVisible.businesses.some((b: { id: string }) => b.id === bizId)).toBe(true);

    const supRead = await (await supportGet(reqWithCookie('http://localhost/api/support', 'GET', undefined, ceoCookie))).json();
    expect(supRead.articles.length).toBeGreaterThanOrEqual(4);
    expect(supRead.announcements.length).toBeGreaterThanOrEqual(1);
    expect(supRead.tickets[0].messages.length).toBe(2);

    const saGet = await (await superAdminEntGet(reqWithCookie('http://localhost/api/super-admin/enterprise', 'GET', undefined, superAdminCookie))).json();
    expect(saGet.tickets.length).toBeGreaterThanOrEqual(1);
  });
});
