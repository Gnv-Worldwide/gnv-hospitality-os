import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-mnt-qr-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { SQLITE_SCHEMA_SQL } from '@/lib/db/schema';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as createBranchRoute } from '@/app/api/manager/branches/route';
import { POST as createEmployeeRoute } from '@/app/api/manager/employees/route';
import { POST as createProductRoute } from '@/app/api/manager/products/route';
import { POST as recordExpenseRoute } from '@/app/api/manager/expenses/route';
import { GET as managerMntGet, POST as managerMntPost, PATCH as managerMntPatch } from '@/app/api/manager/maintenance/route';
import { GET as ceoMntGet, PATCH as ceoMntPatch } from '@/app/api/ceo/maintenance/route';
import { GET as mntAttachmentGet } from '@/app/api/maintenance/attachments/[attachmentId]/route';
import { POST as housekeepingPost, PATCH as housekeepingPatch } from '@/app/api/staff/housekeeping/route';
import { POST as staffOrderRoute } from '@/app/api/staff/orders/route';
import { GET as publicQrRoute } from '@/app/api/public/qr/[token]/route';
import { GET as publicBizRoute } from '@/app/api/public/businesses/[slug]/route';
import { POST as publicQrOrderRoute } from '@/app/api/public/qr/order/route';
import { respondToDepartmentOrder } from '@/lib/domain/order-workflow';
import { updateDepartmentOrderStatus } from '@/lib/domain/orders';
import { evaluateMenuForBusiness } from '@/lib/menu/scheduler';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const PDF_MINI = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n', 'ascii');
const SVG_XSS = Buffer.from('<svg onload="alert(1)"></svg>', 'utf8');

function makeReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function makeFormReq(url: string, method: string, formData: FormData, cookie?: string) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: formData,
  });
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const m = new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`).exec(setCookie);
  return m ? decodeURIComponent(m[1]) : '';
}

describe('Phase E: Mandatory CEO Maintenance Approval & QR Catalogue Visibility', () => {
  let bizAId = '';
  let bizASlug = '';
  let bizABranch1Id = '';
  let bizABranch2Id = '';
  let bizACeoCookie = '';
  let bizABr1ManagerCookie = '';
  let bizABr2ManagerCookie = '';
  let bizACeoUserId = '';

  let bizBId = '';
  let bizBSlug = '';
  let bizBBranch1Id = '';
  let bizBCeoCookie = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const registerOne = async (
      name: string,
      email: string,
      category: string
    ) => {
      const regRes = await registerBusinessRoute(
        makeReq('http://localhost/api/businesses/register', 'POST', {
          businessName: name,
          category,
          country: 'Nigeria',
          city: 'Enugu',
          address: '10 Independence Layout',
          ownerName: `${name} CEO`,
          ownerEmail: email,
          ownerPhone: `+23480${Math.floor(10000000 + Math.random() * 89999999)}`,
          ownerPassword: 'Password123!',
          ownerDateOfBirth: '1988-05-14',
          planCode: 'enterprise',
          startMode: 'pay_now',
        })
      );
      expect(regRes.status).toBe(201);
      const regJson = await regRes.json();
      const bId = String(regJson.business?.id || regJson.businessId || '');
      const bSlug = String(regJson.business?.slug || regJson.slug || '');
      const brId = String(regJson.business?.primaryBranchId || regJson.branchId || '');

      await db.prepare(`UPDATE subscriptions SET status = 'active' WHERE business_id = ?`).run(bId);
      const ceoRow = (await db.prepare(`SELECT id FROM users WHERE email = ? LIMIT 1`).get(email)) as { id: string };

      const loginRes = await loginRoute(
        makeReq('http://localhost/api/auth/login', 'POST', {
          email,
          password: 'Password123!',
          portalType: 'ceo',
        })
      );
      expect(loginRes.status).toBe(200);
      const cookie = extractSessionCookie(loginRes);
      return {
        businessId: bId,
        slug: bSlug,
        branchId: brId,
        ceoUserId: String(ceoRow.id),
        cookie,
      };
    };

    const a = await registerOne('Zenith Grand Hotel', 'ceo.zenith@test.local', 'Hotels');
    bizAId = a.businessId;
    bizASlug = a.slug;
    bizABranch1Id = a.branchId;
    bizACeoUserId = a.ceoUserId;
    bizACeoCookie = a.cookie;

    const br2Res = await createBranchRoute(
      makeReq(
        'http://localhost/api/manager/branches',
        'POST',
        {
          name: 'Zenith Wing Two',
          code: 'ZNT-BR2',
          address: '12 Wing Two Ave',
          city: 'Enugu',
          country: 'Nigeria',
        },
        bizACeoCookie
      )
    );
    expect(br2Res.status).toBe(201);
    bizABranch2Id = String((await br2Res.json()).id);

    // Activate Branch 2 operational settings cleanly
    const br1MgrRes = await createEmployeeRoute(
      makeReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ada Branch One Mgr',
          email: 'ada.br1@zenith.test',
          password: 'Password123!',
          role: 'branch_manager',
          branchId: bizABranch1Id,
        },
        bizACeoCookie
      )
    );
    expect(br1MgrRes.status).toBe(201);

    const br2MgrRes = await createEmployeeRoute(
      makeReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Chidi Branch Two Mgr',
          email: 'chidi.br2@zenith.test',
          password: 'Password123!',
          role: 'branch_manager',
          branchId: bizABranch2Id,
        },
        bizACeoCookie
      )
    );
    expect(br2MgrRes.status).toBe(201);

    // Complete mandatory first-login password change or mark cleared for test managers
    await db
      .prepare(`UPDATE users SET must_change_password = 0 WHERE email IN ('ada.br1@zenith.test', 'chidi.br2@zenith.test')`)
      .run();

    const br1Login = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'ada.br1@zenith.test',
        password: 'Password123!',
        portalType: 'manager',
      })
    );
    expect(br1Login.status).toBe(200);
    bizABr1ManagerCookie = extractSessionCookie(br1Login);

    const br2Login = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'chidi.br2@zenith.test',
        password: 'Password123!',
        portalType: 'manager',
      })
    );
    expect(br2Login.status).toBe(200);
    bizABr2ManagerCookie = extractSessionCookie(br2Login);

    const b = await registerOne('Palm Bistro Dining', 'ceo.palm@test.local', 'Restaurants');
    bizBId = b.businessId;
    bizBSlug = b.slug;
    bizBBranch1Id = b.branchId;
    bizBCeoCookie = b.cookie;
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore temp cleanup errors on Windows
    }
  });

  it('Issue 1: Enforces mandatory CEO maintenance approval, media/quotation attachments, budget caps & cross-tenant isolation', async () => {
    const db = await getDb();
    const kitchenDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? AND type = 'kitchen' LIMIT 1`)
      .get(bizAId, bizABranch1Id)) as { id: string };
    expect(kitchenDept).toBeTruthy();

    // 1. Unsafe SVG attachment must be rejected cleanly
    const badFd = new FormData();
    badFd.set('action', 'create');
    badFd.set('branchId', bizABranch1Id);
    badFd.set('title', 'SVG XSS Test');
    badFd.set('description', 'Attempt to upload invalid SVG');
    badFd.append('files', new File([SVG_XSS], 'evil.svg', { type: 'image/svg+xml' }));
    const badUploadRes = await managerMntPost(
      makeFormReq('http://localhost/api/manager/maintenance', 'POST', badFd, bizABr1ManagerCookie)
    );
    expect(badUploadRes.status).toBe(400);

    // 2. Manager cannot supply approvedBudget or approved status directly
    const spoofRes = await managerMntPost(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'POST',
        {
          branchId: bizABranch1Id,
          title: 'Spoofed Budget',
          description: 'Trying to self-approve',
          approvedBudget: 500000,
          approvalStatus: 'approved',
        },
        bizABr1ManagerCookie
      )
    );
    expect(spoofRes.status).toBe(403);
    expect((await spoofRes.json()).code).toBe('FORBIDDEN_CEO_ONLY');

    // 3. Submit a CRITICAL emergency request with photo PNG + PDF quotation via multipart FormData
    const critFd = new FormData();
    critFd.set('action', 'create');
    critFd.set('branchId', bizABranch1Id);
    critFd.set('departmentId', kitchenDept.id);
    critFd.set('assetType', 'equipment');
    critFd.set('equipmentName', 'Walk-In Cold Room Compressor');
    critFd.set('title', 'Walk-in Freezer Failure');
    critFd.set('description', 'Compressor tripped and temperature rising rapidly.');
    critFd.set('urgency', 'critical');
    critFd.set('estimatedCost', '50000');
    critFd.set('vendorName', 'CoolingPro Engineering Ltd');
    critFd.set('quotationRef', 'QT-CP-882');
    critFd.append('files', new File([PNG_1X1], 'compressor-fault.png', { type: 'image/png' }));
    critFd.append('quotationFile', new File([PDF_MINI], 'coolingpro-quote.pdf', { type: 'application/pdf' }));

    const createRes = await managerMntPost(
      makeFormReq('http://localhost/api/manager/maintenance', 'POST', critFd, bizABr1ManagerCookie)
    );
    expect(createRes.status).toBe(201);
    const createJson = await createRes.json();
    expect(createJson.approvalStatus).toBe('pending_ceo_approval');
    expect(createJson.approvedBudget).toBe(0);
    expect(createJson.urgency).toBe('critical');
    const reqId = String(createJson.id);

    // Critical emergency alerted CEO immediately without bypassing approval
    const ceoNotif = (await db
      .prepare(
        `SELECT * FROM notifications WHERE business_id = ? AND recipient_user_id = ? AND category = 'maintenance_critical_alert' ORDER BY created_at DESC LIMIT 1`
      )
      .get(bizAId, bizACeoUserId)) as Record<string, unknown> | undefined;
    expect(ceoNotif).toBeTruthy();

    // 4. Manager self-approval attempts must fail 403 across BOTH CEO and Manager routes
    const mgrTryCeoRoute = await ceoMntPatch(
      makeReq(
        'http://localhost/api/ceo/maintenance',
        'PATCH',
        { id: reqId, action: 'approve', approvedBudget: 50000 },
        bizABr1ManagerCookie
      )
    );
    expect(mgrTryCeoRoute.status).toBe(403);

    const mgrTrySelfApprove = await managerMntPatch(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'PATCH',
        { id: reqId, action: 'approve', approvedBudget: 50000 },
        bizABr1ManagerCookie
      )
    );
    expect(mgrTrySelfApprove.status).toBe(403);
    expect((await mgrTrySelfApprove.json()).code).toBe('FORBIDDEN_CEO_ONLY');

    // 5. Execution, expense logging, and housekeeping bypass blocked before CEO approval
    const startBeforeCeo = await managerMntPatch(
      makeReq('http://localhost/api/manager/maintenance', 'PATCH', { id: reqId, action: 'start_work' }, bizABr1ManagerCookie)
    );
    expect(startBeforeCeo.status).toBe(403);
    expect((await startBeforeCeo.json()).code).toBe('MAINTENANCE_CEO_APPROVAL_REQUIRED');

    const hkResolveBypass = await housekeepingPatch(
      makeReq(
        'http://localhost/api/staff/housekeeping',
        'PATCH',
        { kind: 'maintenance_request', id: reqId, status: 'resolved', resolutionNotes: 'Bypass test' },
        bizABr1ManagerCookie
      )
    );
    expect(hkResolveBypass.status).toBe(403);
    expect((await hkResolveBypass.json()).code).toBe('MAINTENANCE_CEO_APPROVAL_REQUIRED');

    const directExpBypass = await recordExpenseRoute(
      makeReq(
        'http://localhost/api/manager/expenses',
        'POST',
        { branchId: bizABranch1Id, category: 'Maintenance', description: 'Unapproved AC gas', amount: 15000 },
        bizABr1ManagerCookie
      )
    );
    expect(directExpBypass.status).toBe(403);
    expect((await directExpBypass.json()).code).toBe('MAINTENANCE_CEO_APPROVAL_REQUIRED');

    // 6. Cross-branch & cross-business isolation check
    const br2List = await (await managerMntGet(makeReq('http://localhost/api/manager/maintenance', 'GET', undefined, bizABr2ManagerCookie))).json();
    expect(br2List.requests.some((r: { id: string }) => r.id === reqId)).toBe(false);

    const bizBList = await (await ceoMntGet(makeReq('http://localhost/api/ceo/maintenance', 'GET', undefined, bizBCeoCookie))).json();
    expect(bizBList.requests.some((r: { id: string }) => r.id === reqId)).toBe(false);

    // 7. CEO requests more info -> Manager answers -> CEO approves with budget 50,000
    const infoReqRes = await ceoMntPatch(
      makeReq(
        'http://localhost/api/ceo/maintenance',
        'PATCH',
        { id: reqId, action: 'request_info', infoRequestNote: 'Confirm warranty status & breakdown.' },
        bizACeoCookie
      )
    );
    expect(infoReqRes.status).toBe(200);
    expect((await infoReqRes.json()).approvalStatus).toBe('info_requested');

    const infoSubmitRes = await managerMntPatch(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'PATCH',
        {
          id: reqId,
          action: 'submit_info',
          infoResponseNote: 'Warranty expired 6 months ago; compressor + gas recharge breakdown attached.',
          estimatedCost: 52000,
        },
        bizABr1ManagerCookie
      )
    );
    expect(infoSubmitRes.status).toBe(200);
    expect((await infoSubmitRes.json()).approvalStatus).toBe('pending_ceo_approval');

    const approveRes = await ceoMntPatch(
      makeReq(
        'http://localhost/api/ceo/maintenance',
        'PATCH',
        { id: reqId, action: 'approve', approvedBudget: 50000, comments: 'Approved strictly up to 50k cap.' },
        bizACeoCookie
      )
    );
    expect(approveRes.status).toBe(200);
    expect((await approveRes.json()).approvedBudget).toBe(50000);

    // Verify CEO can view attachments while cross-tenant Business B is blocked
    const ceoQueue = await (await ceoMntGet(makeReq('http://localhost/api/ceo/maintenance', 'GET', undefined, bizACeoCookie))).json();
    const ticketDetail = ceoQueue.requests.find((r: { id: string }) => r.id === reqId);
    expect(ticketDetail.attachments.length).toBe(2);
    const attId = String(ticketDetail.attachments[0].id);

    const ceoDownloadOk = await mntAttachmentGet(
      makeReq(`http://localhost/api/maintenance/attachments/${attId}`, 'GET', undefined, bizACeoCookie),
      { params: Promise.resolve({ attachmentId: attId }) }
    );
    expect(ceoDownloadOk.status).toBe(200);

    const crossBizDownloadDenied = await mntAttachmentGet(
      makeReq(`http://localhost/api/maintenance/attachments/${attId}`, 'GET', undefined, bizBCeoCookie),
      { params: Promise.resolve({ attachmentId: attId }) }
    );
    expect(crossBizDownloadDenied.status).toBe(403);

    // 8. Record approved expense within budget (30,000), block exceeding spend (25,000 > 20,000 remaining)
    const exp1Res = await managerMntPatch(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'PATCH',
        { id: reqId, action: 'record_expense', expenseAmount: 30000, expenseDescription: 'Compressor unit deposit', expenseInvoiceRef: 'INV-101' },
        bizABr1ManagerCookie
      )
    );
    expect(exp1Res.status).toBe(200);
    expect((await exp1Res.json()).actualCostSpent).toBe(30000);

    const expOverRes = await managerMntPatch(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'PATCH',
        { id: reqId, action: 'record_expense', expenseAmount: 25000, expenseDescription: 'Gas + technician fee' },
        bizABr1ManagerCookie
      )
    );
    expect(expOverRes.status).toBe(403);
    expect((await expOverRes.json()).code).toBe('MAINTENANCE_BUDGET_EXCEEDED');

    // Also block budget bypass via /api/manager/expenses with linked maintenanceRequestId
    const expRouteOver = await recordExpenseRoute(
      makeReq(
        'http://localhost/api/manager/expenses',
        'POST',
        {
          branchId: bizABranch1Id,
          category: 'Maintenance',
          description: 'Overflow charge',
          amount: 25000,
          maintenanceRequestId: reqId,
        },
        bizABr1ManagerCookie
      )
    );
    expect(expRouteOver.status).toBe(403);
    expect((await expRouteOver.json()).code).toBe('MAINTENANCE_BUDGET_EXCEEDED');

    // 9. Manager requests budget increase -> CEO approves 65,000 -> Remaining 25,000 spend & completion succeed
    const reqIncRes = await managerMntPatch(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'PATCH',
        { id: reqId, action: 'request_budget_increase', revisedBudgetRequested: 65000, revisedBudgetReason: 'Additional condenser copper coil leak found.' },
        bizABr1ManagerCookie
      )
    );
    expect(reqIncRes.status).toBe(200);
    expect((await reqIncRes.json()).approvalStatus).toBe('budget_revision_requested');

    const ceoRevApprove = await ceoMntPatch(
      makeReq(
        'http://localhost/api/ceo/maintenance',
        'PATCH',
        { id: reqId, action: 'approve_budget_revision', approvedBudget: 65000, comments: 'Approved extra 15k for coil.' },
        bizACeoCookie
      )
    );
    expect(ceoRevApprove.status).toBe(200);
    expect((await ceoRevApprove.json()).approvedBudget).toBe(65000);

    const exp2Res = await managerMntPatch(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'PATCH',
        { id: reqId, action: 'record_expense', expenseAmount: 25000, expenseDescription: 'Coil & gas recharge balance', expenseInvoiceRef: 'INV-102' },
        bizABr1ManagerCookie
      )
    );
    expect(exp2Res.status).toBe(200);
    expect((await exp2Res.json()).actualCostSpent).toBe(55000);

    const completeRes = await managerMntPatch(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'PATCH',
        { id: reqId, action: 'complete_work', completionNotes: 'Compressor replaced, coil brazed, freezer steady at -18C.' },
        bizABr1ManagerCookie
      )
    );
    expect(completeRes.status).toBe(200);
    expect((await completeRes.json()).status).toBe('resolved');

    // Verify audit logs recorded lifecycle transitions
    const audits = (await db
      .prepare(`SELECT action FROM audit_logs WHERE business_id = ? AND entity_id = ? ORDER BY created_at ASC`)
      .all(bizAId, reqId)) as Array<{ action: string }>;
    const actions = audits.map((a) => a.action);
    expect(actions).toContain('maintenance_request_submitted');
    expect(actions).toContain('maintenance_ceo_info_requested');
    expect(actions).toContain('maintenance_info_submitted');
    expect(actions).toContain('maintenance_ceo_approved');
    expect(actions).toContain('maintenance_expense_recorded');
    expect(actions).toContain('maintenance_budget_revision_approved');
    expect(actions).toContain('maintenance_completed');

    // 10. Reject workflow blocks execution
    const rejCreate = await (await managerMntPost(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'POST',
        { branchId: bizABranch1Id, title: 'Cosmetic Lobby Repaint', description: 'Optional paint touchup', urgency: 'low', estimatedCost: 80000 },
        bizABr1ManagerCookie
      )
    )).json();
    const rejRes = await ceoMntPatch(
      makeReq(
        'http://localhost/api/ceo/maintenance',
        'PATCH',
        { id: rejCreate.id, action: 'reject', comments: 'Defer cosmetic painting until Q2.' },
        bizACeoCookie
      )
    );
    expect(rejRes.status).toBe(200);
    expect((await rejRes.json()).approvalStatus).toBe('rejected');

    const startRejected = await managerMntPatch(
      makeReq('http://localhost/api/manager/maintenance', 'PATCH', { id: rejCreate.id, action: 'start_work' }, bizABr1ManagerCookie)
    );
    expect(startRejected.status).toBe(403);
  });

  it('Issue 2: Resolves QR tokens cleanly, shows shared-catalogue categories across branches, enforces branch-specific & cross-biz boundaries, and allows QR cart ordering', async () => {
    const db = await getDb();

    // Create Table 001 + Room 101 QRs on Branch 1 (by Branch 1 Manager)
    const tblRes = await createProductRoute(
      makeReq(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'table', branchId: bizABranch1Id, tableNumber: 'T-01', zone: 'Main Hall', capacity: 4 },
        bizABr1ManagerCookie
      )
    );
    expect(tblRes.status).toBe(201);
    const tblJson = await tblRes.json();
    const tableQrToken = String(tblJson.qrToken);

    const rcatRes = await createProductRoute(
      makeReq(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'room_category', branchId: bizABranch1Id, name: 'Executive Suite', basePrice: 65000, maxOccupancy: 2 },
        bizABr1ManagerCookie
      )
    );
    const rcatId = String((await rcatRes.json()).id);
    const roomRes = await createProductRoute(
      makeReq(
        'http://localhost/api/manager/products',
        'POST',
        { kind: 'room', branchId: bizABranch1Id, categoryId: rcatId, roomNumber: '101', floor: '1', pricePerNight: 65000 },
        bizABr1ManagerCookie
      )
    );
    expect(roomRes.status).toBe(201);
    const roomQrToken = String((await roomRes.json()).qrToken);

    // Ensure Kitchen & Bar departments exist on Branch 2
    let br2Kitchen = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? AND type = 'kitchen' LIMIT 1`)
      .get(bizAId, bizABranch2Id)) as { id: string } | undefined;
    if (!br2Kitchen) {
      const kId = newId('dept');
      await db
        .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type, is_active) VALUES (?, ?, ?, 'Branch 2 Kitchen', 'kitchen', 1)`)
        .run(kId, bizAId, bizABranch2Id);
      br2Kitchen = { id: kId };
    }
    let br2Bar = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? AND type = 'bar' LIMIT 1`)
      .get(bizAId, bizABranch2Id)) as { id: string } | undefined;
    if (!br2Bar) {
      const barId = newId('dept');
      await db
        .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type, is_active) VALUES (?, ?, ?, 'Branch 2 Bar', 'bar', 1)`)
        .run(barId, bizAId, bizABranch2Id);
      br2Bar = { id: barId };
    }

    const catBreakfastRes = await createProductRoute(
      makeReq('http://localhost/api/manager/products', 'POST', { kind: 'product_category', departmentId: br2Kitchen.id, name: 'Breakfast Specials' }, bizABr2ManagerCookie)
    );
    const catBreakfastId = String((await catBreakfastRes.json()).id);

    const catDrinkRes = await createProductRoute(
      makeReq('http://localhost/api/manager/products', 'POST', { kind: 'product_category', departmentId: br2Bar.id, name: 'Signature Drinks' }, bizABr2ManagerCookie)
    );
    const catDrinkId = String((await catDrinkRes.json()).id);

    const jollofRes = await createProductRoute(
      makeReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          departmentId: br2Kitchen.id,
          categoryId: catBreakfastId,
          name: 'Yam & Egg Breakfast',
          productType: 'prepared_food',
          sellingPrice: 4500,
          openingQty: 20,
          unit: 'plate',
        },
        bizABr2ManagerCookie
      )
    );
    expect(jollofRes.status).toBe(201);
    const yamId = String((await jollofRes.json()).id);

    const cocktailRes = await createProductRoute(
      makeReq(
        'http://localhost/api/manager/products',
        'POST',
        {
          departmentId: br2Bar.id,
          categoryId: catDrinkId,
          name: 'Fresh Chapman',
          productType: 'beverage',
          sellingPrice: 2500,
          openingQty: 30,
          unit: 'glass',
        },
        bizABr2ManagerCookie
      )
    );
    expect(cocktailRes.status).toBe(201);
    const chapmanId = String((await cocktailRes.json()).id);

    // Unpublished/inactive draft item must remain hidden, and Business B's item must stay isolated
    await createProductRoute(
      makeReq(
        'http://localhost/api/manager/products',
        'POST',
        { departmentId: br2Kitchen.id, name: 'Disabled Secret Soup', productType: 'prepared_food', sellingPrice: 9000, openingQty: 5 },
        bizABr2ManagerCookie
      )
    ).then(async (r) => {
      const pid = (await r.json()).id;
      await db.prepare(`UPDATE products SET is_active = 0 WHERE id = ?`).run(pid);
    });

    const bizBMgrRes = await createEmployeeRoute(
      makeReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Palm Ops Manager',
          email: 'mgr.palm@test.local',
          password: 'Password123!',
          role: 'manager',
          branchId: bizBBranch1Id,
        },
        bizBCeoCookie
      )
    );
    expect(bizBMgrRes.status).toBe(201);
    await db.prepare(`UPDATE users SET must_change_password = 0 WHERE email = 'mgr.palm@test.local'`).run();
    const bizBMgrLogin = await loginRoute(
      makeReq('http://localhost/api/auth/login', 'POST', {
        email: 'mgr.palm@test.local',
        password: 'Password123!',
        portalType: 'manager',
      })
    );
    const bizBManagerCookie = extractSessionCookie(bizBMgrLogin);

    const bizBKitchen = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? AND type = 'kitchen' LIMIT 1`)
      .get(bizBId, bizBBranch1Id)) as { id: string };
    await createProductRoute(
      makeReq(
        'http://localhost/api/manager/products',
        'POST',
        { departmentId: bizBKitchen.id, name: 'Palm Secret Steak', productType: 'prepared_food', sellingPrice: 15000, openingQty: 10 },
        bizBManagerCookie
      )
    );

    // 1. Verify QR resolution for Table & Room tokens (with trimmed token tolerance)
    const qrTableRes = await publicQrRoute(
      makeReq(`http://localhost/api/public/qr/${encodeURIComponent(` ${tableQrToken} `)}`, 'GET'),
      { params: Promise.resolve({ token: ` ${tableQrToken} ` }) }
    );
    expect(qrTableRes.status).toBe(200);
    const qrTableJson = await qrTableRes.json();
    expect(qrTableJson.businessSlug).toBe(bizASlug);
    expect(qrTableJson.branchId).toBe(bizABranch1Id);
    expect(qrTableJson.orderType).toBe('dine_in');

    const qrRoomRes = await publicQrRoute(
      makeReq(`http://localhost/api/public/qr/${roomQrToken}`, 'GET'),
      { params: Promise.resolve({ token: roomQrToken }) }
    );
    expect(qrRoomRes.status).toBe(200);
    expect((await qrRoomRes.json()).orderType).toBe('room_service');

    // 2. Public storefront on Primary Branch (shared mode) returns BOTH Kitchen & Bar items + Categories!
    const storeRes = await publicBizRoute(
      makeReq(`http://localhost/api/public/businesses/${bizASlug}?branchId=${bizABranch1Id}`, 'GET'),
      { params: Promise.resolve({ slug: bizASlug }) }
    );
    expect(storeRes.status).toBe(200);
    const storeJson = await storeRes.json();
    expect(storeJson.menuItems.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining([yamId, chapmanId]));
    expect(storeJson.menuItems.some((i: { name: string }) => i.name === 'Disabled Secret Soup')).toBe(false);
    expect(storeJson.menuItems.some((i: { name: string }) => i.name === 'Palm Secret Steak')).toBe(false);
    expect(storeJson.productCategories.map((c: { name: string }) => c.name)).toEqual(
      expect.arrayContaining(['Breakfast Specials', 'Signature Drinks'])
    );

    // 3. Guest QR Order at Table T-01 (Branch 1) orders shared menu items cleanly & routes to Branch 1 Kitchen & Bar
    const qrOrderRes = await publicQrOrderRoute(
      makeReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: tableQrToken,
        guestName: 'Table 1 Guest',
        paymentMethod: 'cash',
        items: [
          { productId: yamId, quantity: 2 },
          { productId: chapmanId, quantity: 1 },
        ],
      })
    );
    expect(qrOrderRes.status).toBe(201);
    const qrOrderJson = await qrOrderRes.json();
    expect(qrOrderJson.orderRef).toBeTruthy();
    expect(qrOrderJson.departmentOrders.length).toBe(2);

    // 4. Staff POS route STILL enforces strict single-branch product ownership (403 FORBIDDEN_BRANCH)
    const staffCrossRes = await staffOrderRoute(
      makeReq(
        'http://localhost/api/staff/orders',
        'POST',
        { branchId: bizABranch1Id, items: [{ productId: yamId, quantity: 1 }] },
        bizABr1ManagerCookie
      )
    );
    expect(staffCrossRes.status).toBe(403);
    expect((await staffCrossRes.json()).code).toBe('FORBIDDEN_BRANCH');

    // 5. Branch-specific menu_mode strictly isolates Branch 1 storefront & blocks Branch 2 items
    await db.prepare(`UPDATE businesses SET menu_mode = 'branch_specific' WHERE id = ?`).run(bizAId);
    const branchSpecificRes = await publicBizRoute(
      makeReq(`http://localhost/api/public/businesses/${bizASlug}?branchId=${bizABranch1Id}`, 'GET'),
      { params: Promise.resolve({ slug: bizASlug }) }
    );
    expect(branchSpecificRes.status).toBe(200);
    const bsJson = await branchSpecificRes.json();
    expect(bsJson.menuItems).toEqual([]);
    expect(bsJson.productCategories).toEqual([]);

    const brSpecOrder = await publicQrOrderRoute(
      makeReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: tableQrToken,
        paymentMethod: 'cash',
        items: [{ productId: yamId, quantity: 1 }],
      })
    );
    expect(brSpecOrder.status).toBe(403);

    // Restore shared mode and verify empty business storefront (HTTP 200 empty menu vs 404 missing slug)
    await db.prepare(`UPDATE businesses SET menu_mode = 'shared' WHERE id = ?`).run(bizAId);
    const emptySlugRes = await publicBizRoute(
      makeReq(`http://localhost/api/public/businesses/nonexistent-hotel-slug-${crypto.randomBytes(4).toString('hex')}`, 'GET'),
      { params: Promise.resolve({ slug: 'nonexistent-hotel-slug' }) }
    );
    expect(emptySlugRes.status).toBe(404);

    // Missing business_profiles row still resolves via LEFT JOIN
    const evalCheck = await evaluateMenuForBusiness(db, {
      businessId: bizBId,
      branchId: bizBBranch1Id,
      includeUnavailable: true,
    });
    expect(evalCheck.allEvaluatedItems.length).toBe(1);
    expect(evalCheck.allEvaluatedItems[0].canOrder).toBe(true);
  });

  it('H-1, H-2, M-1, M-2 Regressions: concurrent budget locking, strict Migration 024 RLS, legacy SQLite upgrade & deferred shared-menu stock deduction', async () => {
    const db = await getDb();

    // --- H-2: Static audit verification of Migration 024 SQL ---
    const m024Sql = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/024_maintenance_ceo_approval_workflow.sql'),
      'utf8'
    );
    expect(m024Sql).toContain("'maintenance_requests'");
    expect(m024Sql).toContain("'maintenance_attachments'");
    expect(m024Sql).toContain("'maintenance_expenses'");
    expect(m024Sql).toContain("'maintenance_events'");
    expect(m024Sql).toContain('FORCE ROW LEVEL SECURITY');
    expect(m024Sql).toContain("REVOKE ALL ON TABLE public.%I FROM service_role");
    expect(m024Sql).toContain("NULLIF(current_setting(''app.current_business_id'', true), '''')");
    expect(m024Sql).not.toMatch(/current_setting\([^)]+\)\s*=\s*''\s*OR/i);

    // --- H-1: Simultaneous maintenance expense recording cannot exceed approved budget ---
    const raceTicket = await (await managerMntPost(
      makeReq(
        'http://localhost/api/manager/maintenance',
        'POST',
        {
          branchId: bizABranch1Id,
          title: 'Concurrent Pump Repair',
          description: 'Verify parallel budget spend cannot exceed approved cap.',
          urgency: 'high',
          estimatedCost: 20000,
        },
        bizABr1ManagerCookie
      )
    )).json();
    const raceId = String(raceTicket.id);
    const raceApprove = await ceoMntPatch(
      makeReq(
        'http://localhost/api/ceo/maintenance',
        'PATCH',
        { id: raceId, action: 'approve', approvedBudget: 20000, comments: 'Strict 20k cap' },
        bizACeoCookie
      )
    );
    expect(raceApprove.status).toBe(200);

    // Fire 3 concurrent 15,000 expense calls against a 20,000 budget (at most ONE may succeed)
    const parallelResults = await Promise.all([
      managerMntPatch(
        makeReq(
          'http://localhost/api/manager/maintenance',
          'PATCH',
          { id: raceId, action: 'record_expense', expenseAmount: 15000, expenseDescription: 'Parallel spend 1' },
          bizABr1ManagerCookie
        )
      ),
      managerMntPatch(
        makeReq(
          'http://localhost/api/manager/maintenance',
          'PATCH',
          { id: raceId, action: 'record_expense', expenseAmount: 15000, expenseDescription: 'Parallel spend 2' },
          bizABr1ManagerCookie
        )
      ),
      recordExpenseRoute(
        makeReq(
          'http://localhost/api/manager/expenses',
          'POST',
          {
            branchId: bizABranch1Id,
            category: 'Maintenance',
            description: 'Parallel spend 3',
            amount: 15000,
            maintenanceRequestId: raceId,
          },
          bizABr1ManagerCookie
        )
      ),
    ]);
    const okCount = parallelResults.filter((r) => r.status === 200 || r.status === 201).length;
    const deniedCount = parallelResults.filter((r) => r.status === 403 || r.status === 409).length;
    expect(okCount).toBe(1);
    expect(deniedCount).toBe(2);

    const raceTicketRow = (await db
      .prepare(`SELECT approved_budget, actual_cost_spent FROM maintenance_requests WHERE id = ?`)
      .get(raceId)) as { approved_budget: number; actual_cost_spent: number };
    expect(raceTicketRow.actual_cost_spent).toBe(15000);
    expect(raceTicketRow.actual_cost_spent).toBeLessThanOrEqual(raceTicketRow.approved_budget);

    // --- M-2A: Missing destination branch department fails closed without cross-branch dept assignment ---
    const specialtyDeptId = newId('dept');
    await db
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type, is_active) VALUES (?, ?, ?, 'Teppanyaki Grill', 'custom', 1)`)
      .run(specialtyDeptId, bizAId, bizABranch2Id);
    const teppanProdRes = await createProductRoute(
      makeReq(
        'http://localhost/api/manager/products',
        'POST',
        { departmentId: specialtyDeptId, name: 'Wagyu Teppanyaki', productType: 'prepared_food', sellingPrice: 28000, openingQty: 10 },
        bizABr2ManagerCookie
      )
    );
    expect(teppanProdRes.status).toBe(201);
    const teppanProdId = String((await teppanProdRes.json()).id);

    const tableRow = (await db
      .prepare(`SELECT qr_token FROM tables WHERE business_id = ? AND branch_id = ? LIMIT 1`)
      .get(bizAId, bizABranch1Id)) as { qr_token: string };

    const missingDeptOrder = await publicQrOrderRoute(
      makeReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: tableRow.qr_token,
        paymentMethod: 'cash',
        items: [{ productId: teppanProdId, quantity: 1 }],
      })
    );
    expect(missingDeptOrder.status).toBe(409);
    expect((await missingDeptOrder.json()).code).toBe('BRANCH_DEPARTMENT_MISSING');

    // --- M-2B: Deferred inventory deduction at 'preparing' stage deducts Branch 2 stock & recipe ingredients accurately ---
    await db.prepare(`UPDATE businesses SET inventory_deduction_stage = 'preparing' WHERE id = ?`).run(bizAId);
    const br2Kitchen = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND branch_id = ? AND type = 'kitchen' LIMIT 1`)
      .get(bizAId, bizABranch2Id)) as { id: string };

    const flourId = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_active, is_available)
         VALUES (?, ?, ?, ?, 'Shared Pasta Flour', 'SKU-FLR', 'ingredient', 'kg', 1000, 0, 10, 10, 1, 1)`
      )
      .run(flourId, bizAId, bizABranch2Id, br2Kitchen.id);

    const pastaDishId = newId('prd');
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, is_recipe_item, is_active, is_available)
         VALUES (?, ?, ?, ?, 'Truffle Fresh Pasta', 'SKU-PST', 'prepared_food', 'plate', 1000, 8500, 0, 0, 1, 1, 1)`
      )
      .run(pastaDishId, bizAId, bizABranch2Id, br2Kitchen.id);

    await db
      .prepare(
        `INSERT INTO recipes (id, business_id, product_id, ingredient_product_id, quantity_required, unit)
         VALUES (?, ?, ?, ?, 0.5, 'kg')`
      )
      .run(newId('rcp'), bizAId, pastaDishId, flourId);

    const deferredQrOrder = await publicQrOrderRoute(
      makeReq('http://localhost/api/public/qr/order', 'POST', {
        qrToken: tableRow.qr_token,
        guestName: 'Pasta Guest',
        paymentMethod: 'cash',
        items: [{ productId: pastaDishId, quantity: 2 }],
      })
    );
    expect(deferredQrOrder.status).toBe(201);
    const defOrderJson = await deferredQrOrder.json();
    const defDeptOrderId = String(defOrderJson.departmentOrders[0].id);

    // At 'received', deferred stage 'preparing' must not have deducted flour yet
    const flourBeforePrep = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(flourId)) as { current_qty: number };
    expect(flourBeforePrep.current_qty).toBe(10);

    // At 'accepted', still not deducted
    await respondToDepartmentOrder(db, {
      departmentOrderId: defDeptOrderId,
      businessId: bizAId,
      action: 'accept',
      estimatedPrepMinutes: 15,
      actorUserId: bizACeoUserId,
      actorName: 'Chef',
    });
    const flourAfterAccept = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(flourId)) as { current_qty: number };
    expect(flourAfterAccept.current_qty).toBe(10);

    // At 'preparing', deducts 2 * 0.5kg = 1.0kg on Branch 2 flour + logs stock_movements under Branch 2
    await updateDepartmentOrderStatus(db, {
      departmentOrderId: defDeptOrderId,
      businessId: bizAId,
      newStatus: 'preparing',
      actorUserId: bizACeoUserId,
      actorName: 'Chef',
    });
    const flourAfterPrep = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(flourId)) as { current_qty: number };
    expect(flourAfterPrep.current_qty).toBe(9);

    const moveRow = (await db
      .prepare(`SELECT branch_id, department_id, quantity_delta FROM stock_movements WHERE business_id = ? AND product_id = ? AND reference_id = ?`)
      .get(bizAId, flourId, defOrderJson.orderId)) as { branch_id: string; department_id: string; quantity_delta: number };
    expect(moveRow.branch_id).toBe(bizABranch2Id);
    expect(moveRow.department_id).toBe(br2Kitchen.id);
    expect(moveRow.quantity_delta).toBe(-1);

    // At 'completed', no duplicate deduction occurs
    await updateDepartmentOrderStatus(db, {
      departmentOrderId: defDeptOrderId,
      businessId: bizAId,
      newStatus: 'completed',
      actorUserId: bizACeoUserId,
      actorName: 'Chef',
    });
    const flourAfterComplete = (await db.prepare(`SELECT current_qty FROM products WHERE id = ?`).get(flourId)) as { current_qty: number };
    expect(flourAfterComplete.current_qty).toBe(9);

    // --- M-1: Legacy pre-024 SQLite DB upgrade preserves existing rows and creates new index cleanly ---
    const legacyPath = path.join(os.tmpdir(), `gnv-legacy-pre024-${Date.now()}.db`);
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const rawLegacy = new DatabaseSync(legacyPath);
      const pre024Sql = SQLITE_SCHEMA_SQL
        .replace(/,\s*maintenance_request_id TEXT\b/, '')
        .replace(/CREATE TABLE IF NOT EXISTS maintenance_requests[\s\S]*?CREATE INDEX IF NOT EXISTS idx_maintenance_biz ON maintenance_requests\(business_id, status, created_at\);/, `
          CREATE TABLE IF NOT EXISTS maintenance_requests (
            id TEXT PRIMARY KEY,
            ticket_ref TEXT NOT NULL UNIQUE,
            business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL,
            priority TEXT NOT NULL DEFAULT 'medium',
            status TEXT NOT NULL DEFAULT 'open',
            reported_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            assigned_to TEXT NOT NULL DEFAULT '',
            resolution_notes TEXT NOT NULL DEFAULT '',
            cost_estimate REAL NOT NULL DEFAULT 0,
            resolved_at TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE INDEX IF NOT EXISTS idx_maintenance_biz ON maintenance_requests(business_id, status, created_at);
        `)
        .replace(/CREATE TABLE IF NOT EXISTS maintenance_attachments[\s\S]*?CREATE INDEX IF NOT EXISTS idx_mnt_events_req ON maintenance_events\(business_id, maintenance_request_id, created_at\);/, '');
      rawLegacy.exec(pre024Sql);
      rawLegacy.exec(`
        INSERT INTO businesses (id, slug, name, category) VALUES ('biz_leg', 'legacy-hotel', 'Legacy Hotel', 'Hotels');
        INSERT INTO branches (id, business_id, name, code, address, city, state, country)
        VALUES ('br_leg', 'biz_leg', 'Main', 'MAIN', '1 Legacy Rd', 'Enugu', 'Enugu', 'Nigeria');
        INSERT INTO maintenance_requests (id, ticket_ref, business_id, branch_id, title, description, priority, status, cost_estimate)
        VALUES ('mnt_leg_1', 'MNT-LEGACY-01', 'biz_leg', 'br_leg', 'Old Boiler Check', 'Legacy pre-024 ticket', 'high', 'open', 12000);
        INSERT INTO expenses (id, business_id, branch_id, category, description, amount, expense_date)
        VALUES ('exp_leg_1', 'biz_leg', 'br_leg', 'Utilities', 'Legacy diesel', 5000, '2026-12-01');
      `);
      rawLegacy.close();

      await closeDbForTest();
      process.env.HOSPITALITY_DB_PATH = legacyPath;
      const upgradedDb = await getDb();

      const legacyTicket = (await upgradedDb
        .prepare(`SELECT id, title, approval_status, estimated_cost FROM maintenance_requests WHERE id = ?`)
        .get('mnt_leg_1')) as { id: string; title: string; approval_status: string; estimated_cost: number } | undefined;
      expect(legacyTicket?.title).toBe('Old Boiler Check');
      expect(legacyTicket?.approval_status).toBe('pending_ceo_approval');

      const legacyExpense = (await upgradedDb
        .prepare(`SELECT id, amount, maintenance_request_id FROM expenses WHERE id = ?`)
        .get('exp_leg_1')) as { id: string; amount: number; maintenance_request_id: string | null } | undefined;
      expect(legacyExpense?.amount).toBe(5000);
      expect(legacyExpense?.maintenance_request_id).toBeNull();

      const idxRow = (await upgradedDb
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_maintenance_biz_approval'`)
        .get()) as { name?: string } | undefined;
      expect(idxRow?.name).toBe('idx_maintenance_biz_approval');
    } finally {
      await closeDbForTest();
      process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
      try {
        if (fs.existsSync(legacyPath)) fs.unlinkSync(legacyPath);
      } catch {
        // ignore cleanup on Windows
      }
    }
  });
});
