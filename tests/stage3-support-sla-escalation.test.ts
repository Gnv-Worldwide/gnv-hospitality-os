import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';

const TEST_DB_PATH = path.join(os.tmpdir(), `hospitality-stage3-support-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'stage3-test-auth-secret-32-chars-minimum!';
process.env.PAYMENT_ENCRYPTION_KEY = 'stage3-test-enc-key-32-chars-minimum!';
process.env.LICENCE_SIGNING_SECRET = 'stage3-test-lic-secret-32-chars-minimum!';

import { closeDbForTest, getDb } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { bootstrapRootAdmin } from '@/lib/auth/root-bootstrap';
import { computeTotpAtStep } from '@/lib/auth/totp';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { syncSupportSlaStatuses } from '@/lib/domain/support';
import { deliverDeferredSubscriptionNotice } from '@/lib/saas/notifications';
import { POST as registerBizPost } from '@/app/api/businesses/register/route';
import { POST as loginPost } from '@/app/api/auth/login/route';
import { POST as platformMfaPost } from '@/app/api/auth/platform-mfa/route';
import { POST as branchPost } from '@/app/api/manager/branches/route';
import { POST as employeePost } from '@/app/api/manager/employees/route';
import { GET as supportGet, POST as supportPost } from '@/app/api/support/route';
import { POST as supportAttachPost } from '@/app/api/support/attachments/route';
import { GET as supportAttachGet } from '@/app/api/support/attachments/[id]/route';
import { GET as rootOverviewGet } from '@/app/api/root-control/overview/route';
import { POST as rootStaffPost } from '@/app/api/root-control/staff/route';
import { POST as rootTicketsPost } from '@/app/api/root-control/tickets/route';
import { POST as rootGovPost } from '@/app/api/root-control/governance/route';
import { GET as saEnterpriseGet, PATCH as saEnterprisePatch } from '@/app/api/super-admin/enterprise/route';
import { GET as saHealthGet } from '@/app/api/super-admin/health/route';

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const TINY_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'ascii');
const FAKE_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookie)}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function makeFormReq(url: string, fd: FormData, cookie?: string) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookie)}`;
  return new NextRequest(url, { method: 'POST', headers, body: fd });
}

describe('Stage 3 — Enterprise Support, Complaints, Escalation, SLA & Root Override', () => {
  let rootCookie = '';
  let sa1Id = '';
  let sa2Id = '';
  let sa1Cookie = '';
  let sa2Cookie = '';
  let supportCookie = '';
  let billingCookie = '';
  let opsCookie = '';
  let techCookie = '';

  let bizAId = '';
  let branchA1Id = '';
  let branchA2Id = '';
  let ceoACookie = '';
  let mgrA1Cookie = '';
  let bizBId = '';
  let ceoBCookie = '';

  let ticketBillId = '';
  let ticketTechId = '';
  let ticketOpsId = '';
  let ticketA1Id = '';
  let ticketA2Id = '';
  let partyAttachmentId = '';
  let internalAttachmentId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const enrollAndLogin = async (email: string, password: string, portal: 'gnv_staff' | 'super_admin' | 'root_control') => {
      const l1 = await loginPost(makeJsonReq('http://localhost/api/auth/login', 'POST', { email, password, portal }));
      expect(l1.status).toBe(200);
      const l1Json = (await l1.json()) as { requiresMfaEnrollment?: boolean; enrollmentToken?: string; challengeToken?: string };
      expect(l1Json.requiresMfaEnrollment).toBe(true);
      const stRes = await platformMfaPost(
        makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', { action: 'enroll_start', enrollmentToken: l1Json.enrollmentToken })
      );
      const { base32Secret } = (await stRes.json()) as { base32Secret: string };
      const cfRes = await platformMfaPost(
        makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
          action: 'enroll_confirm',
          enrollmentToken: l1Json.enrollmentToken,
          totpCode: computeTotpAtStep(base32Secret, Math.floor(Date.now() / 1000 / 30)),
        })
      );
      expect(cfRes.status).toBe(200);
      return cfRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    };

    // Bootstrap Root Admin & MFA login
    const rootPw = 'RootStage3Strong!2027';
    const rootBoot = await bootstrapRootAdmin({ email: 'root.stage3@hospitalityos.ng', fullName: 'Root Stage 3', password: rootPw });
    const rl1 = await loginPost(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: rootBoot.email, password: rootPw, portal: 'root_control' })
    );
    const { challengeToken } = (await rl1.json()) as { challengeToken: string };
    const rl2 = await platformMfaPost(
      makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
        action: 'verify_login',
        challengeToken,
        totpCode: computeTotpAtStep(rootBoot.totp.base32Secret, Math.floor(Date.now() / 1000 / 30)),
      })
    );
    rootCookie = rl2.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(rootCookie).toBeTruthy();

    // Create 2 Super Admins & 4 Specialist Staff (Support/Ops/Billing on SA1, Tech unattached or SA1)
    const pw = 'PlatformStage3Strong!2027';
    const s1 = await rootStaffPost(
      makeJsonReq('http://localhost/api/root-control/staff', 'POST', { email: 'sa1.stage3@hospitalityos.ng', fullName: 'SA1 Stage3', roleSlugOrId: 'super_admin', password: pw, requirePasswordChange: false }, rootCookie)
    );
    const s2 = await rootStaffPost(
      makeJsonReq('http://localhost/api/root-control/staff', 'POST', { email: 'sa2.stage3@hospitalityos.ng', fullName: 'SA2 Stage3', roleSlugOrId: 'super_admin', password: pw, requirePasswordChange: false }, rootCookie)
    );
    sa1Id = ((await s1.json()) as { staff: { userId: string } }).staff.userId;
    sa2Id = ((await s2.json()) as { staff: { userId: string } }).staff.userId;
    sa1Cookie = await enrollAndLogin('sa1.stage3@hospitalityos.ng', pw, 'gnv_staff');
    sa2Cookie = await enrollAndLogin('sa2.stage3@hospitalityos.ng', pw, 'gnv_staff');

    const supCreate = await rootStaffPost(
      makeJsonReq('http://localhost/api/root-control/staff', 'POST', { email: 'sup.stage3@hospitalityos.ng', fullName: 'Support Spec', roleSlugOrId: 'support_admin', password: pw, managingSuperAdminId: sa1Id, requirePasswordChange: false }, rootCookie)
    );
    const bilCreate = await rootStaffPost(
      makeJsonReq('http://localhost/api/root-control/staff', 'POST', { email: 'bil.stage3@hospitalityos.ng', fullName: 'Billing Spec', roleSlugOrId: 'billing_admin', password: pw, managingSuperAdminId: sa1Id, requirePasswordChange: false }, rootCookie)
    );
    const opsCreate = await rootStaffPost(
      makeJsonReq('http://localhost/api/root-control/staff', 'POST', { email: 'ops.stage3@hospitalityos.ng', fullName: 'Ops Spec', roleSlugOrId: 'operations_admin', password: pw, managingSuperAdminId: sa1Id, requirePasswordChange: false }, rootCookie)
    );
    const techCreate = await rootStaffPost(
      makeJsonReq('http://localhost/api/root-control/staff', 'POST', { email: 'tech.stage3@hospitalityos.ng', fullName: 'Tech Spec', roleSlugOrId: 'technical_support', password: pw, managingSuperAdminId: sa1Id, requirePasswordChange: false }, rootCookie)
    );
    expect(supCreate.status).toBe(201);
    expect(bilCreate.status).toBe(201);
    expect(opsCreate.status).toBe(201);
    expect(techCreate.status).toBe(201);

    supportCookie = await enrollAndLogin('sup.stage3@hospitalityos.ng', pw, 'gnv_staff');
    billingCookie = await enrollAndLogin('bil.stage3@hospitalityos.ng', pw, 'gnv_staff');
    opsCookie = await enrollAndLogin('ops.stage3@hospitalityos.ng', pw, 'gnv_staff');
    techCookie = await enrollAndLogin('tech.stage3@hospitalityos.ng', pw, 'gnv_staff');

    // Register Business A (2 branches + restricted manager on Branch A1) and unpaid Business B
    const regA = await registerBizPost(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Atlantic Palms Lagos',
        category: 'Hotels',
        businessEmail: 'ceoA.stage3@atlantic.test',
        ownerName: 'CEO Atlantic',
        ownerEmail: 'ceoA.stage3@atlantic.test',
        ownerPassword: 'CeoPassword123!',
        ownerDateOfBirth: '1988-05-14',
        address: '10 Victoria Island',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
      })
    );
    expect(regA.status).toBe(201);
    const regAJson = (await regA.json()) as { business: { id: string; primaryBranchId: string } };
    bizAId = regAJson.business.id;
    branchA1Id = regAJson.business.primaryBranchId;

    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceoa.stage3@atlantic.test'`).run();
    const loginA = await loginPost(makeJsonReq('http://localhost/api/auth/login', 'POST', { email: 'ceoA.stage3@atlantic.test', password: 'CeoPassword123!' }));
    ceoACookie = loginA.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const br2Res = await branchPost(
      makeJsonReq('http://localhost/api/manager/branches', 'POST', { name: 'Ikoyi Wing', code: 'IKY-02', address: '22 Ikoyi Rd', city: 'Lagos', state: 'Lagos', country: 'Nigeria' }, ceoACookie)
    );
    expect(br2Res.status).toBe(201);
    branchA2Id = ((await br2Res.json()) as { id: string }).id;

    // Create Branch A1-restricted branch_manager
    const empRes = await employeePost(
      makeJsonReq('http://localhost/api/manager/employees', 'POST', {
        fullName: 'Manager A1',
        email: 'mgra1.stage3@atlantic.test',
        role: 'branch_manager',
        branchId: branchA1Id,
        temporaryPassword: 'MgrTempPassword123!',
      }, ceoACookie)
    );
    expect(empRes.status).toBe(201);
    await db.prepare(`UPDATE users SET email_verified = 1, must_change_password = 0 WHERE LOWER(email) = 'mgra1.stage3@atlantic.test'`).run();
    const loginMgrA1 = await loginPost(
      makeJsonReq('http://localhost/api/auth/login', 'POST', { email: 'mgra1.stage3@atlantic.test', password: 'MgrTempPassword123!' })
    );
    mgrA1Cookie = loginMgrA1.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Register Business B with unpaid pending_payment subscription
    const regB = await registerBizPost(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Unpaid Test Lounge',
        category: 'Bars',
        startMode: 'pay_now',
        planCode: 'essential',
        businessEmail: 'ceob.stage3@unpaid.test',
        ownerName: 'CEO Unpaid',
        ownerEmail: 'ceob.stage3@unpaid.test',
        ownerPassword: 'CeoPassword123!',
        ownerDateOfBirth: '1988-05-14',
        address: '45 Lekki',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
      })
    );
    expect(regB.status).toBe(201);
    bizBId = ((await regB.json()) as { business: { id: string } }).business.id;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceob.stage3@unpaid.test'`).run();
    const loginB = await loginPost(makeJsonReq('http://localhost/api/auth/login', 'POST', { email: 'ceob.stage3@unpaid.test', password: 'CeoPassword123!' }));
    ceoBCookie = loginB.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore cleanup error
    }
  });

  it('1. Business ticket creation, multipart screenshot/PDF validation, SVG rejection, idempotency, and branch isolation', async () => {
    // Reject disguised SVG upload
    const badFd = new FormData();
    badFd.set('subject', 'Bad File Test');
    badFd.set('category', 'technical');
    badFd.set('message', 'Trying disguised SVG screenshot');
    badFd.append('file', new File([FAKE_SVG], 'evil.png', { type: 'image/png' }));
    const badRes = await supportPost(makeFormReq('http://localhost/api/support', badFd, ceoACookie));
    expect(badRes.status).toBe(400);

    // Valid ticket on Branch A1 with screenshot + PDF + idempotency key
    const fd1 = new FormData();
    fd1.set('subject', 'POS Terminal Printing Failure');
    fd1.set('category', 'technical');
    fd1.set('priority', 'high');
    fd1.set('severity', 'high');
    fd1.set('branchId', branchA1Id);
    fd1.set('clientTxId', 'tx-unique-branch-a1');
    fd1.set('message', 'Receipt thermal printer stalls on checkout in A1.');
    fd1.append('file', new File([TINY_PNG], 'pos-screen.png', { type: 'image/png' }));
    fd1.append('file', new File([TINY_PDF], 'printer-log.pdf', { type: 'application/pdf' }));

    const res1 = await supportPost(makeFormReq('http://localhost/api/support', fd1, ceoACookie));
    expect(res1.status).toBe(201);
    const j1 = (await res1.json()) as { ticketRef: string; id: string; attachments: Array<{ id: string }> };
    expect(j1.ticketRef).toMatch(/^SUP-/);
    expect(j1.attachments.length).toBe(2);
    ticketA1Id = j1.id;
    ticketTechId = j1.id;
    partyAttachmentId = j1.attachments[0].id;

    // Duplicate clientTxId returns existing ticket without creating duplicate
    const dupFd = new FormData();
    dupFd.set('subject', 'POS Terminal Printing Failure');
    dupFd.set('category', 'technical');
    dupFd.set('branchId', branchA1Id);
    dupFd.set('clientTxId', 'tx-unique-branch-a1');
    dupFd.set('message', 'Receipt thermal printer stalls on checkout in A1.');
    const dupRes = await supportPost(makeFormReq('http://localhost/api/support', dupFd, ceoACookie));
    expect(dupRes.status).toBe(200);
    expect(((await dupRes.json()) as { idempotentReplay: boolean; id: string }).idempotentReplay).toBe(true);

    // Create ticket on Branch A2
    const resA2 = await supportPost(
      makeJsonReq('http://localhost/api/support', 'POST', {
        subject: 'Billing Renewal Invoice Mismatch',
        category: 'billing',
        priority: 'high',
        branchId: branchA2Id,
        message: 'Annual pro-rata line item looks incorrect for Ikoyi.',
      }, ceoACookie)
    );
    expect(resA2.status).toBe(201);
    ticketA2Id = ((await resA2.json()) as { id: string }).id;
    ticketBillId = ticketA2Id;

    // Create onboarding complaint on Biz A
    const resOps = await supportPost(
      makeJsonReq('http://localhost/api/support', 'POST', {
        subject: 'CAC Document Verification Pending',
        category: 'onboarding',
        priority: 'normal',
        branchId: branchA1Id,
        message: 'Please review our hotel license verification packet.',
      }, ceoACookie)
    );
    expect(resOps.status).toBe(201);
    ticketOpsId = ((await resOps.json()) as { id: string }).id;

    // Branch A1 manager CANNOT create ticket on Branch A2
    const crossBranchCreate = await supportPost(
      makeJsonReq('http://localhost/api/support', 'POST', {
        subject: 'Unauthorized branch attempt',
        category: 'general',
        branchId: branchA2Id,
        message: 'Should be rejected for A1 manager',
      }, mgrA1Cookie)
    );
    expect(crossBranchCreate.status).toBe(403);

    // Branch A1 manager sees A1 tickets but NEVER A2 ticket
    const mgrGet = await (await supportGet(makeJsonReq('http://localhost/api/support', 'GET', undefined, mgrA1Cookie))).json() as { tickets: Array<{ id: string }> };
    expect(mgrGet.tickets.some((t) => t.id === ticketA1Id)).toBe(true);
    expect(mgrGet.tickets.some((t) => t.id === ticketA2Id)).toBe(false);

    // Cross-branch reply rejected
    const mgrCrossReply = await supportPost(
      makeJsonReq('http://localhost/api/support', 'POST', { action: 'reply', ticketId: ticketA2Id, message: 'Cross branch reply' }, mgrA1Cookie)
    );
    expect(mgrCrossReply.status).toBe(403);

    // Cross-business attachment & ticket view rejected
    expect((await supportAttachGet(makeJsonReq(`http://localhost/api/support/attachments/${partyAttachmentId}`, 'GET', undefined, ceoBCookie), { params: Promise.resolve({ id: partyAttachmentId }) })).status).toBe(403);
    // Authorized branch manager CAN download A1 screenshot
    const mgrDl = await supportAttachGet(makeJsonReq(`http://localhost/api/support/attachments/${partyAttachmentId}`, 'GET', undefined, mgrA1Cookie), { params: Promise.resolve({ id: partyAttachmentId }) });
    expect(mgrDl.status).toBe(200);
    expect(mgrDl.headers.get('content-type')).toBe('image/png');
  });

  it('2. Specialist staff role isolation, internal note & attachment secrecy, and sanitized tech diagnostics', async () => {
    // Billing Admin sees billing ticket, NOT technical/onboarding unassigned tickets
    const bilWs = (await (await rootOverviewGet(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, billingCookie))).json()) as { tickets: Array<{ id: string }> };
    expect(bilWs.tickets.some((t) => t.id === ticketBillId)).toBe(true);
    expect(bilWs.tickets.some((t) => t.id === ticketTechId)).toBe(false);

    // Billing Admin cannot reassign tickets (403)
    expect(
      (await rootTicketsPost(makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'assign', ticketId: ticketBillId, assigneeUserId: sa1Id }, billingCookie))).status
    ).toBe(403);

    // Operations Admin sees onboarding ticket, NOT billing ticket
    const opsWs = (await (await rootOverviewGet(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, opsCookie))).json()) as { tickets: Array<{ id: string }> };
    expect(opsWs.tickets.some((t) => t.id === ticketOpsId)).toBe(true);
    expect(opsWs.tickets.some((t) => t.id === ticketBillId)).toBe(false);

    // Technical Support sees tech ticket, receives sanitized diagnostics only
    const techWs = (await (await rootOverviewGet(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, techCookie))).json()) as { tickets: Array<{ id: string }> };
    expect(techWs.tickets.some((t) => t.id === ticketTechId)).toBe(true);
    expect(techWs.tickets.some((t) => t.id === ticketBillId)).toBe(false);

    const techHealthRes = await saHealthGet(makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, techCookie));
    expect(techHealthRes.status).toBe(200);
    const techHealthText = JSON.stringify(await techHealthRes.json());
    expect(techHealthText).not.toContain('AUTH_SECRET');
    expect(techHealthText).not.toContain('stage3-test-auth-secret');

    // Add internal note + internal-only attachment on ticketA1Id
    expect(
      (await rootTicketsPost(makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'add_internal_note', ticketId: ticketA1Id, note: 'CONFIDENTIAL: Suspected firmware token bug.' }, techCookie))).status
    ).toBe(200);

    const intFd = new FormData();
    intFd.set('ticketId', ticketA1Id);
    intFd.set('visibility', 'internal_only');
    intFd.set('file', new File([TINY_PDF], 'internal-trace.pdf', { type: 'application/pdf' }));
    const intAttRes = await supportAttachPost(makeFormReq('http://localhost/api/support/attachments', intFd, techCookie));
    expect(intAttRes.status).toBe(201);
    internalAttachmentId = ((await intAttRes.json()) as { attachment: { id: string } }).attachment.id;

    // Business CEO CANNOT see internal notes, internal attachment metadata, or download internal attachment
    const ceoGet = await (await supportGet(makeJsonReq('http://localhost/api/support', 'GET', undefined, ceoACookie))).json() as {
      tickets: Array<{ id: string; internalNotes?: unknown; attachments: Array<{ id: string }>; events: Array<{ visibility?: string; event_type?: string }> }>;
    };
    const ceoTicket = ceoGet.tickets.find((t) => t.id === ticketA1Id)!;
    expect(ceoTicket).toBeTruthy();
    expect(ceoTicket.internalNotes).toBeUndefined();
    expect(ceoTicket.attachments.some((a) => a.id === internalAttachmentId)).toBe(false);
    expect(ceoTicket.events.some((e) => e.event_type === 'internal_note_added')).toBe(false);
    expect(
      (await supportAttachGet(makeJsonReq(`http://localhost/api/support/attachments/${internalAttachmentId}`, 'GET', undefined, ceoACookie), { params: Promise.resolve({ id: internalAttachmentId }) })).status
    ).toBe(403);
  });

  it('3. Lifecycle transitions, business reopen policy, Super Admin team isolation & enterprise side-door parity', async () => {
    // Support Admin assigns ticketA1 -> waiting_business -> Business replies -> transitions to in_progress -> Resolve -> Business reopens
    const staffAssign = await rootTicketsPost(
      makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'reply', ticketId: ticketA1Id, message: 'Please reboot POS and confirm firmware version.', awaitingBusiness: true }, techCookie)
    );
    expect(staffAssign.status).toBe(200);
    expect(((await staffAssign.json()) as { status: string }).status).toBe('waiting_business');

    // Super Admin 1 assigns ticketOpsId into SA1 team
    expect(
      (await rootTicketsPost(makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'assign', ticketId: ticketOpsId, assigneeUserId: sa1Id }, sa1Cookie))).status
    ).toBe(200);

    // Super Admin 2 cannot view or mutate SA1 team's ticket or enterprise side-door
    const sa2Enterprise = (await (await saEnterpriseGet(makeJsonReq('http://localhost/api/super-admin/enterprise', 'GET', undefined, sa2Cookie))).json()) as { tickets: Array<{ id: string }> };
    expect(sa2Enterprise.tickets.some((t) => t.id === ticketOpsId)).toBe(false);
    expect(
      (await saEnterprisePatch(makeJsonReq('http://localhost/api/super-admin/enterprise', 'PATCH', { kind: 'ticket_status', ticketId: ticketOpsId, status: 'resolved' }, sa2Cookie))).status
    ).toBe(403);

    // Business replies to ticketA1 -> moves from waiting_business to open/in_progress
    const bizReply = await supportPost(
      makeJsonReq('http://localhost/api/support', 'POST', { action: 'reply', ticketId: ticketA1Id, message: 'Rebooted terminal; issue persists.' }, ceoACookie)
    );
    expect(bizReply.status).toBe(200);

    // Resolve ticketA1 -> Business reopens -> Close ticketA1 -> Business self-reopen blocked (403)
    expect(
      (await rootTicketsPost(makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'update_status', ticketId: ticketA1Id, status: 'resolved' }, techCookie))).status
    ).toBe(200);
    const reopenRes = await supportPost(
      makeJsonReq('http://localhost/api/support', 'POST', { action: 'reopen', ticketId: ticketA1Id, reason: 'Problem returned after shift handover.' }, ceoACookie)
    );
    expect(reopenRes.status).toBe(200);

    expect(
      (await rootTicketsPost(makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'update_status', ticketId: ticketA1Id, status: 'closed' }, sa1Cookie))).status
    ).toBe(200);
    const closedReopen = await supportPost(
      makeJsonReq('http://localhost/api/support', 'POST', { action: 'reopen', ticketId: ticketA1Id, reason: 'Should be blocked once closed.' }, ceoACookie)
    );
    expect(closedReopen.status).toBe(403);
  });

  it('4. SLA targets, deduplicated warning & breach alerts, Root cross-team reassignment & subscription-independent emergency intervention', async () => {
    const db = await getDb();

    // SLA policy config: Billing Admin forbidden (403), Super Admin/Root allowed (200)
    expect(
      (await rootGovPost(makeJsonReq('http://localhost/api/root-control/governance', 'POST', { action: 'upsert_sla_policy', category: 'billing', severity: 'critical', firstResponseMinutes: 10, resolutionMinutes: 60 }, billingCookie))).status
    ).toBe(403);
    expect(
      (await rootGovPost(makeJsonReq('http://localhost/api/root-control/governance', 'POST', { action: 'upsert_sla_policy', category: 'billing', severity: 'critical', firstResponseMinutes: 10, resolutionMinutes: 60 }, sa1Cookie))).status
    ).toBe(200);

    // Backdate ticketOpsId SLA to trigger deduplicated breach alert
    await db
      .prepare(`UPDATE support_tickets SET created_at = ?, sla_due_at = ? WHERE id = ?`)
      .run(new Date(Date.now() - 3600_000).toISOString(), new Date(Date.now() - 60_000).toISOString(), ticketOpsId);

    const run1 = await syncSupportSlaStatuses(db);
    expect(run1.breachesTriggered).toBeGreaterThanOrEqual(1);
    // Re-running immediately triggers zero duplicate breach alerts
    const run2 = await syncSupportSlaStatuses(db);
    expect(run2.breachesTriggered).toBe(0);
    expect(run2.warningsTriggered).toBe(0);

    // Non-Root cannot reassign across teams
    expect(
      (await rootTicketsPost(makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'reassign_cross_team', ticketId: ticketOpsId, targetSuperAdminId: sa2Id, reason: 'Trying unauthorized cross-team' }, sa1Cookie))).status
    ).toBe(403);

    // Root Admin reassigns ticketOpsId cleanly to SA2 team
    const rootReassign = await rootTicketsPost(
      makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'reassign_cross_team', ticketId: ticketOpsId, targetSuperAdminId: sa2Id, reason: 'Transferring onboarding escalation to SA2 regional desk' }, rootCookie)
    );
    expect(rootReassign.status).toBe(200);

    // Unpaid Business B submits serious fraud/security ticket
    const bizBTicketRes = await supportPost(
      makeJsonReq('http://localhost/api/support', 'POST', {
        subject: 'Unauthorized Card Chargeback Spike',
        category: 'fraud',
        priority: 'urgent',
        severity: 'critical',
        message: 'Urgent suspected POS fraud report.',
      }, ceoBCookie)
    );
    expect(bizBTicketRes.status).toBe(201);
    const bizBTicketId = ((await bizBTicketRes.json()) as { id: string }).id;

    // Super Admin cannot run emergency_intervene (403)
    expect(
      (await rootTicketsPost(makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'emergency_intervene', ticketId: bizBTicketId, incidentClassification: 'fraud_suspected', reason: 'Attempt emergency override by Super Admin' }, sa1Cookie))).status
    ).toBe(403);

    // Root Admin intervenes regardless of unpaid pending_payment subscription
    const rootEmerg = await rootTicketsPost(
      makeJsonReq('http://localhost/api/root-control/tickets', 'POST', {
        action: 'emergency_intervene',
        ticketId: bizBTicketId,
        incidentClassification: 'fraud_suspected',
        severity: 'critical',
        restrictBusinessState: 'payouts_frozen',
        riskLevel: 'high_risk',
        reason: 'Critical fraud investigation requiring immediate freeze regardless of subscription.',
      }, rootCookie)
    );
    expect(rootEmerg.status).toBe(200);
    const emergJson = (await rootEmerg.json()) as { bypassSubscriptionRestrictions: boolean; currentTier: string };
    expect(emergJson.bypassSubscriptionRestrictions).toBe(true);
    expect(emergJson.currentTier).toBe('root_admin');

    // Verify immutable support_ticket_events cannot be altered or deleted
    await expect(db.prepare(`UPDATE support_ticket_events SET summary = 'tampered' WHERE ticket_id = ?`).run(bizBTicketId)).rejects.toThrow();
    await expect(db.prepare(`DELETE FROM support_ticket_events WHERE ticket_id = ?`).run(bizBTicketId)).rejects.toThrow();

    // Deferred subscription notification RLS & ownership protection regression checks
    const subA = (await db.prepare(`SELECT id FROM subscriptions WHERE business_id = ? LIMIT 1`).get(bizAId)) as { id: string };
    const subB = (await db.prepare(`SELECT id FROM subscriptions WHERE business_id = ? LIMIT 1`).get(bizBId)) as { id: string };
    const okDeferred = await deliverDeferredSubscriptionNotice(
      db,
      {
        businessId: bizAId,
        subscriptionId: subA.id,
        milestone: 'registration',
        title: 'Regression Notification OK',
        message: 'Verified deferred notice persisted.',
        targetEmail: 'ceoa.stage3@atlantic.test',
        targetPhone: '',
      },
      { throwOnError: true }
    );
    expect(okDeferred.emailRecorded).toBe(true);

    // Cross-tenant subscriptionId mismatch must reject when throwOnError=true, and stay non-blocking when omitted
    await expect(
      deliverDeferredSubscriptionNotice(
        db,
        {
          businessId: bizAId,
          subscriptionId: subB.id,
          milestone: 'registration',
          title: 'Cross Tenant Tampers',
          message: 'Should be rejected.',
          targetEmail: 'ceoa.stage3@atlantic.test',
          targetPhone: '',
        },
        { throwOnError: true }
      )
    ).rejects.toThrow(/does not belong to target business/i);

    const safeNonBlocking = await deliverDeferredSubscriptionNotice(db, {
      businessId: 'biz_missing_non_blocking',
      subscriptionId: subB.id,
      milestone: 'registration',
      title: 'Non-Blocking Fallback',
      message: 'Should not throw or break registration.',
      targetEmail: 'nobody@test.invalid',
      targetPhone: '',
    });
    expect(safeNonBlocking.emailRecorded).toBe(false);
  });
});
