import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-stage2-portals-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'test_auth_secret_stage2_portals_9876543210';

import { closeDbForTest, getDb } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { bootstrapRootAdmin } from '@/lib/auth/root-bootstrap';
import { computeTotpAtStep } from '@/lib/auth/totp';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { setPlatformInviteEmailObserver } from '@/lib/domain/platform-staff';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as authMeRoute } from '@/app/api/auth/me/route';
import { POST as platformMfaRoute } from '@/app/api/auth/platform-mfa/route';
import { DELETE as sessionsDeleteRoute, GET as sessionsGetRoute } from '@/app/api/auth/sessions/route';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { GET as customerSupportGet, POST as customerSupportPost } from '@/app/api/support/route';
import { GET as rootOverviewRoute } from '@/app/api/root-control/overview/route';
import { POST as rootStaffPost } from '@/app/api/root-control/staff/route';
import { PATCH as rootStaffPatch } from '@/app/api/root-control/staff/[id]/route';
import { GET as rootInvitesGet, PATCH as rootInvitesPatch } from '@/app/api/root-control/invitations/route';
import { GET as inviteAcceptGet, POST as inviteAcceptPost } from '@/app/api/root-control/invitations/accept/route';
import { POST as rootTicketsPost } from '@/app/api/root-control/tickets/route';
import { POST as rootGovernancePost } from '@/app/api/root-control/governance/route';
import { GET as saOverviewRoute } from '@/app/api/super-admin/overview/route';
import { GET as saHealthRoute } from '@/app/api/super-admin/health/route';
import { PATCH as saEnterprisePatch } from '@/app/api/super-admin/enterprise/route';
import { POST as saPaymentsPost } from '@/app/api/super-admin/payments/route';
import { GET as saPlansGet, POST as saPlansPost } from '@/app/api/super-admin/plans/route';
import { GET as saBizGet, PATCH as saBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { GET as saEmailsGet } from '@/app/api/super-admin/emails/route';
import { GET as guestIdGet } from '@/app/api/staff/reception/guest-id/[registrationId]/route';
import { PlatformMfaGate } from '@/components/platform/PlatformMfaGate';
import { PlatformWorkforcePanel } from '@/components/platform/PlatformWorkforcePanel';
import {
  PlatformAuditSecurityAndAccountPanel,
  PlatformEscalationsAndGovernancePanel,
  PlatformTicketWorkspace,
} from '@/components/platform/PlatformGovernanceSubpanels';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Stage 2: Root Control Centre, GNV Staff Portal, Super Admin Extension & Invitation Onboarding', () => {
  const rootEmail = 'root.stage2@hospitalityos.ng';
  const rootPw = 'RootStage2#Secure!2027';
  let rootTotpSecret = '';
  let rootCookie = '';

  const saEmail = 'sa.stage2@hospitalityos.ng';
  const saPw = 'SuperStage2#Secure!2027';
  let saUserId = '';
  let saCookie = '';

  const opsEmail = 'ops.stage2@hospitalityos.ng';
  const opsPw = 'OpsStage2#Secure!2027';
  let opsCookie = '';

  const billingEmail = 'billing.stage2@hospitalityos.ng';
  const billingPw = 'BillStage2#Secure!2027';
  let billingCookie = '';

  const techEmail = 'tech.stage2@hospitalityos.ng';
  const techPw = 'TechStage2#Secure!2027';
  let techCookie = '';

  let sampleBizId = '';
  let ceoCookie = '';
  let sampleTicketId = '';
  let capturedInvites: Array<{ email: string; invitationId: string; rawToken: string; action: string }> = [];

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);
    setPlatformInviteEmailObserver((evt) => capturedInvites.push(evt));

    const rootBoot = await bootstrapRootAdmin({
      email: rootEmail,
      fullName: 'Stage2 Root Owner',
      phone: '+2348000007777',
      password: rootPw,
    });
    rootTotpSecret = rootBoot.totp.base32Secret;

    // Login Root Admin through mandatory TOTP challenge
    const r1 = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: rootEmail,
        password: rootPw,
        portal: 'root_control',
      })
    );
    expect(r1.status).toBe(200);
    const r1Json = await r1.json();
    expect(r1Json.requiresMfa).toBe(true);
    const r2 = await platformMfaRoute(
      makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
        action: 'verify_login',
        challengeToken: r1Json.challengeToken,
        totpCode: computeTotpAtStep(rootTotpSecret, Math.floor(Date.now() / 1000 / 30)),
      })
    );
    expect(r2.status).toBe(200);
    rootCookie = r2.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(rootCookie).toBeTruthy();

    // Register a tenant business & verify its CEO
    const bizRes = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Lagos Harbour Suites',
        category: 'Hotels',
        businessEmail: 'ceo@lagosharbour.test',
        ownerName: 'Yemi Harbour',
        ownerEmail: 'ceo@lagosharbour.test',
        ownerPassword: 'CeoPassword123!',
        ownerDateOfBirth: '1988-05-14',
        address: '2 Marina Rd',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
      })
    );
    expect(bizRes.status).toBe(201);
    const bizJson = await bizRes.json();
    sampleBizId = bizJson.business.id;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@lagosharbour.test'`).run();
    const ceoLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@lagosharbour.test',
        password: 'CeoPassword123!',
      })
    );
    expect(ceoLogin.status).toBe(200);
    ceoCookie = ceoLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create a support ticket from CEO
    const tRes = await customerSupportPost(
      makeJsonReq(
        'http://localhost/api/support',
        'POST',
        {
          subject: 'Urgent payout settlement verification',
          category: 'billing',
          priority: 'high',
          message: 'Please review settlement batch #44.',
        },
        ceoCookie
      )
    );
    expect(tRes.status).toBe(201);
    const tJson = await tRes.json();
    sampleTicketId = tJson.id || tJson.ticketId;
    expect(sampleTicketId).toBeTruthy();
  });

  afterAll(async () => {
    setPlatformInviteEmailObserver(null);
    await closeDbForTest();
    try {
      if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1. Enforces portal boundary login checks, live /api/auth/me authority, and zero unauthenticated API access', async () => {
    // Business CEO blocked from GNV portals
    expect(
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@lagosharbour.test',
            password: 'CeoPassword123!',
            portal: 'gnv_staff',
          })
        )
      ).status
    ).toBe(403);
    expect(
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@lagosharbour.test',
            password: 'CeoPassword123!',
            portal: 'root_control',
          })
        )
      ).status
    ).toBe(403);

    // Stage 2 governance endpoints fail closed without session
    expect((await rootOverviewRoute(makeJsonReq('http://localhost/api/root-control/overview', 'GET'))).status).toBe(401);
    expect((await rootInvitesGet(makeJsonReq('http://localhost/api/root-control/invitations', 'GET'))).status).toBe(401);
    expect(
      (
        await rootTicketsPost(
          makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'assign', ticketId: sampleTicketId })
        )
      ).status
    ).toBe(401);

    // Business CEO cannot call Stage 2 endpoints
    expect(
      (await rootOverviewRoute(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, ceoCookie)))
        .status
    ).toBe(403);

    // /api/auth/me returns full platformAuthority for verified Root Admin
    const meRes = await authMeRoute(makeJsonReq('http://localhost/api/auth/me', 'GET', undefined, rootCookie));
    expect(meRes.status).toBe(200);
    const meJson = await meRes.json();
    expect(meJson.authorizedPortal).toBe('/root-control');
    expect(meJson.requiresMfaEnrollment).toBe(false);
    expect(meJson.platformAuthority).toMatchObject({
      roleSlug: 'root_admin',
      hierarchyLevel: 1,
      isRootAdmin: true,
    });
  });

  it('2. Root Admin creates Super Admin & Specialists, Super Admin is denied root_control login and Root-only actions', async () => {
    const saCreate = await rootStaffPost(
      makeJsonReq(
        'http://localhost/api/root-control/staff',
        'POST',
        {
          email: saEmail,
          fullName: 'Adebayo SuperAdmin',
          roleSlugOrId: 'super_admin',
          password: saPw,
          requirePasswordChange: false,
        },
        rootCookie
      )
    );
    expect(saCreate.status).toBe(201);
    saUserId = (await saCreate.json()).staff.userId;

    // Super Admin cannot sign into /root-control portal
    expect(
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: saEmail,
            password: saPw,
            portal: 'root_control',
          })
        )
      ).status
    ).toBe(403);

    const saAuth = await loginPlatformAdminWithMfaInTest(saEmail, saPw, { portal: 'gnv_staff' });
    expect(saAuth.status).toBe(200);
    saCookie = saAuth.cookie;

    // Root creates Operations, Billing, Technical Support specialists assigned to Super Admin
    for (const [email, name, role, pw] of [
      [opsEmail, 'Kemi Operations', 'operations_admin', opsPw],
      [billingEmail, 'Musa Billing', 'billing_admin', billingPw],
      [techEmail, 'Damilola Tech', 'technical_support', techPw],
    ] as const) {
      const res = await rootStaffPost(
        makeJsonReq(
          'http://localhost/api/root-control/staff',
          'POST',
          {
            email,
            fullName: name,
            roleSlugOrId: role,
            password: pw,
            managingSuperAdminId: saUserId,
            requirePasswordChange: false,
          },
          rootCookie
        )
      );
      expect(res.status).toBe(201);
    }

    opsCookie = (await loginPlatformAdminWithMfaInTest(opsEmail, opsPw, { portal: 'gnv_staff' })).cookie;
    billingCookie = (await loginPlatformAdminWithMfaInTest(billingEmail, billingPw, { portal: 'gnv_staff' })).cookie;
    techCookie = (await loginPlatformAdminWithMfaInTest(techEmail, techPw, { portal: 'gnv_staff' })).cookie;

    // Verify specialist workspaces only receive authorized endpoints (server-side RBAC, not UI-only)
    expect(
      (
        await saEnterprisePatch(
          makeJsonReq(
            'http://localhost/api/super-admin/enterprise',
            'PATCH',
            { kind: 'business_verification', businessId: sampleBizId, verificationStatus: 'verified', isMarketplacePublished: true },
            opsCookie
          )
        )
      ).status
    ).toBe(200);
    expect((await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, opsCookie))).status).toBe(403);
    expect((await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, billingCookie))).status).toBe(200);
    expect((await saHealthRoute(makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, techCookie))).status).toBe(200);
    expect((await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, techCookie))).status).toBe(403);

    // Specialists cannot approve deletion requests or trigger Root governance controls
    expect(
      (
        await rootGovernancePost(
          makeJsonReq(
            'http://localhost/api/root-control/governance',
            'POST',
            { action: 'decide_business_deletion', requestId: 'bdel_fake', decision: 'approve', reason: 'Unauthorized' },
            billingCookie
          )
        )
      ).status
    ).toBe(403);
  });

  it('3. Full Invitation Workflow: Invite -> Masked Listing -> Resend Rotates Token -> Accept & Complete Mandatory MFA -> Suspend Revokes', async () => {
    const invEmail = 'support.invitee@hospitalityos.ng';
    const invRes = await rootStaffPost(
      makeJsonReq(
        'http://localhost/api/root-control/staff',
        'POST',
        {
          mode: 'invite',
          email: invEmail,
          fullName: 'Ada Support Invitee',
          roleSlugOrId: 'support_admin',
          department: 'Customer Complaints',
          ttlHours: 24,
        },
        saCookie
      )
    );
    expect(invRes.status).toBe(201);
    const invJson = await invRes.json();
    const invitationId = invJson.invitation.invitationId;
    const firstToken = capturedInvites.find((e) => e.email === invEmail && e.action === 'invite')!.rawToken;
    expect(firstToken).toBeTruthy();

    // GET /api/root-control/invitations lists status & expiry WITHOUT exposing raw tokens or token_hash
    const listRes = await rootInvitesGet(makeJsonReq('http://localhost/api/root-control/invitations', 'GET', undefined, saCookie));
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    const row = (listJson.invitations as Array<Record<string, unknown>>).find((i) => i.id === invitationId)!;
    expect(row).toBeDefined();
    expect(row.status).toBe('pending');
    expect(row.token_hash).toBeUndefined();
    expect(row.invitationToken).toBeUndefined();

    // Resend rotates token -> old token becomes invalid
    const resendRes = await rootInvitesPatch(
      makeJsonReq(
        'http://localhost/api/root-control/invitations',
        'PATCH',
        { action: 'resend', invitationId, ttlHours: 72 },
        saCookie
      )
    );
    expect(resendRes.status).toBe(200);
    const secondToken = capturedInvites.find((e) => e.email === invEmail && e.action === 'resend')!.rawToken;
    expect(secondToken).not.toBe(firstToken);
    expect(
      (await inviteAcceptGet(makeJsonReq(`http://localhost/api/root-control/invitations/accept?token=${firstToken}`, 'GET'))).status
    ).toBe(404);

    // Inspect new invitation metadata cleanly
    const checkNew = await inviteAcceptGet(
      makeJsonReq(`http://localhost/api/root-control/invitations/accept?token=${secondToken}`, 'GET')
    );
    expect(checkNew.status).toBe(200);

    // Accept invitation -> establishes password & returns enrollmentToken for mandatory MFA setup
    const acceptRes = await inviteAcceptPost(
      makeJsonReq('http://localhost/api/root-control/invitations/accept', 'POST', {
        token: secondToken,
        password: 'InviteeStrong#Password2027!',
        phone: '+2348091112222',
      })
    );
    expect(acceptRes.status).toBe(201);
    const acceptJson = await acceptRes.json();
    expect(acceptJson.mfaEnrollmentToken).toBeTruthy();
    const inviteeUserId = acceptJson.staff.userId;

    // Without completing TOTP MFA enrollment, cannot access portal APIs yet; complete real enrollment now
    const startRes = await platformMfaRoute(
      makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
        action: 'enroll_start',
        enrollmentToken: acceptJson.mfaEnrollmentToken,
      })
    );
    expect(startRes.status).toBe(200);
    const { base32Secret } = await startRes.json();
    const confirmRes = await platformMfaRoute(
      makeJsonReq('http://localhost/api/auth/platform-mfa', 'POST', {
        action: 'enroll_confirm',
        enrollmentToken: acceptJson.mfaEnrollmentToken,
        totpCode: computeTotpAtStep(base32Secret, Math.floor(Date.now() / 1000 / 30)),
      })
    );
    expect(confirmRes.status).toBe(200);
    const inviteeCookie = confirmRes.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(inviteeCookie).toBeTruthy();

    // Super Admin assigns ticket -> Support Invitee replies, adds hidden internal note, escalates to Root Admin
    expect(
      (
        await rootTicketsPost(
          makeJsonReq(
            'http://localhost/api/root-control/tickets',
            'POST',
            { action: 'assign', ticketId: sampleTicketId, assigneeUserId: inviteeUserId },
            saCookie
          )
        )
      ).status
    ).toBe(200);

    expect(
      (
        await rootTicketsPost(
          makeJsonReq(
            'http://localhost/api/root-control/tickets',
            'POST',
            { action: 'reply', ticketId: sampleTicketId, message: 'Investigating your settlement request now.' },
            inviteeCookie
          )
        )
      ).status
    ).toBe(200);

    expect(
      (
        await rootTicketsPost(
          makeJsonReq(
            'http://localhost/api/root-control/tickets',
            'POST',
            { action: 'add_internal_note', ticketId: sampleTicketId, note: 'CONFIDENTIAL: Potential gateway mismatch flagged for Root.' },
            inviteeCookie
          )
        )
      ).status
    ).toBe(200);

    // Verify customer's own /api/support does NOT leak internal platform notes
    const custSup = await (await customerSupportGet(makeJsonReq('http://localhost/api/support', 'GET', undefined, ceoCookie))).json();
    expect(JSON.stringify(custSup)).not.toContain('CONFIDENTIAL: Potential gateway mismatch');

    // Escalate to Root Admin -> Super Admin cannot override a root_admin escalation -> Root Admin decides it
    const escRes = await rootTicketsPost(
      makeJsonReq(
        'http://localhost/api/root-control/tickets',
        'POST',
        { action: 'escalate', ticketId: sampleTicketId, toTier: 'root_admin', reason: 'High-value settlement requires Root verification' },
        saCookie
      )
    );
    expect(escRes.status).toBe(200);
    const escId = (await escRes.json()).escalationId;

    expect(
      (
        await rootGovernancePost(
          makeJsonReq(
            'http://localhost/api/root-control/governance',
            'POST',
            { action: 'review_escalation', escalationId: escId, decisionStatus: 'approved', decisionNotes: 'Self-approve' },
            saCookie
          )
        )
      ).status
    ).toBe(403);

    expect(
      (
        await rootGovernancePost(
          makeJsonReq(
            'http://localhost/api/root-control/governance',
            'POST',
            { action: 'review_escalation', escalationId: escId, decisionStatus: 'overridden', decisionNotes: 'Verified by Root Admin' },
            rootCookie
          )
        )
      ).status
    ).toBe(200);

    // Super Admin submits deletion request -> Root Admin only can decide
    const delReq = await rootGovernancePost(
      makeJsonReq(
        'http://localhost/api/root-control/governance',
        'POST',
        { action: 'request_business_deletion', businessId: sampleBizId, reason: 'Duplicate sandbox registration closure request' },
        saCookie
      )
    );
    expect(delReq.status).toBe(200);
    const delReqId = (await delReq.json()).requestId;

    expect(
      (
        await rootGovernancePost(
          makeJsonReq(
            'http://localhost/api/root-control/governance',
            'POST',
            { action: 'decide_business_deletion', requestId: delReqId, decision: 'approve', reason: 'Attempt bypass' },
            saCookie
          )
        )
      ).status
    ).toBe(403);

    expect(
      (
        await rootGovernancePost(
          makeJsonReq(
            'http://localhost/api/root-control/governance',
            'POST',
            { action: 'decide_business_deletion', requestId: delReqId, decision: 'reject', reason: 'Retain business records for financial reconciliation' },
            rootCookie
          )
        )
      ).status
    ).toBe(200);

    // Platform session management works cleanly + suspending staff immediately revokes access
    expect((await sessionsGetRoute(makeJsonReq('http://localhost/api/auth/sessions', 'GET', undefined, inviteeCookie))).status).toBe(200);
    expect(
      (await sessionsDeleteRoute(makeJsonReq('http://localhost/api/auth/sessions', 'DELETE', { revokeAllOthers: true }, inviteeCookie))).status
    ).toBe(200);

    const suspRes = await rootStaffPatch(
      makeJsonReq(
        `http://localhost/api/root-control/staff/${inviteeUserId}`,
        'PATCH',
        { action: 'update_status', status: 'suspended', reason: 'Contract ended' },
        saCookie
      ),
      { params: Promise.resolve({ id: inviteeUserId }) }
    );
    expect(suspRes.status).toBe(200);
    expect((await rootOverviewRoute(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, inviteeCookie))).status).toBe(401);

    // Root updates platform ops settings and reads immutable platform audit logs
    expect(
      (
        await rootGovernancePost(
          makeJsonReq(
            'http://localhost/api/root-control/governance',
            'POST',
            {
              action: 'update_platform_settings',
              supportEmail: 'support@hospitalityos.ng',
              supportPhone: '+2349100788490',
              maintenanceBanner: 'Stage 2 verification healthy',
              enforceStrictVerification: true,
            },
            rootCookie
          )
        )
      ).status
    ).toBe(200);

    const rootWs = await (await rootOverviewRoute(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, rootCookie))).json();
    expect(Array.isArray(rootWs.auditLogs) && rootWs.auditLogs.length > 0).toBe(true);
    expect(rootWs.platformSettings?.opsConfig?.maintenanceBanner).toBe('Stage 2 verification healthy');
  });

  it('4. Renders Stage 2 UI panels (MFA Gate, Workforce, Tickets, Escalations, Audit/Account) cleanly without runtime errors', async () => {
    const rootWs = await (await rootOverviewRoute(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, rootCookie))).json();

    const mfaHtml = renderToStaticMarkup(
      React.createElement(PlatformMfaGate, {
        prompt: { mode: 'challenge', challengeToken: 'chal_dummy', email: rootEmail },
        onSuccess: () => {},
        onBackToLogin: () => {},
        onSwitchPrompt: () => {},
      })
    );
    expect(mfaHtml).toContain('Two-Factor Verification Required');
    expect(mfaHtml).toContain('Lost device? Recover MFA');

    const wfHtml = renderToStaticMarkup(
      React.createElement(PlatformWorkforcePanel, {
        callerAuthority: rootWs.authority,
        staff: rootWs.staff,
        roles: rootWs.roles,
        invitations: rootWs.invitations,
        transfers: rootWs.transfers,
        onRefresh: async () => {},
        onNotify: () => {},
      })
    );
    expect(wfHtml).toContain('Staff Directory');
    expect(wfHtml).toContain('Adebayo SuperAdmin');
    expect(wfHtml).toContain('Transfer Team');

    const tHtml = renderToStaticMarkup(
      React.createElement(PlatformTicketWorkspace, {
        callerAuthority: rootWs.authority,
        tickets: rootWs.tickets,
        staff: rootWs.staff,
        onRefresh: async () => {},
        onNotify: () => {},
      })
    );
    expect(tHtml).toContain('Urgent payout settlement verification');
    expect(tHtml).toContain('Internal Platform Notes');

    const escHtml = renderToStaticMarkup(
      React.createElement(PlatformEscalationsAndGovernancePanel, {
        callerAuthority: rootWs.authority,
        escalations: rootWs.escalations,
        businesses: rootWs.businesses,
        riskAssessments: rootWs.riskAssessments,
        restrictions: rootWs.restrictions,
        deletionRequests: rootWs.deletionRequests,
        onRefresh: async () => {},
        onNotify: () => {},
      })
    );
    expect(escHtml).toContain('Escalated Cases');
    expect(escHtml).toContain('Business Deletion Approval Queue');

    const auditHtml = renderToStaticMarkup(
      React.createElement(PlatformAuditSecurityAndAccountPanel, {
        mode: 'audit',
        callerAuthority: rootWs.authority,
        notifications: rootWs.notifications,
        auditLogs: rootWs.auditLogs,
        securityLogs: rootWs.securityLogs,
        activeSessions: rootWs.activeSessions,
        platformSettings: rootWs.platformSettings,
        onRefresh: async () => {},
        onNotify: () => {},
      })
    );
    expect(auditHtml).toContain('Immutable Administrative Audit Records');
  });

  it('5. Enforces strict Technical Support, Billing Admin, and Operations Admin least-privilege boundaries', async () => {
    // Technical Support: sanitized health diagnostics only; NO secrets, NO guest ID docs, NO billing/plans/emails
    const techHealthRes = await saHealthRoute(makeJsonReq('http://localhost/api/super-admin/health', 'GET', undefined, techCookie));
    expect(techHealthRes.status).toBe(200);
    const healthJson = await techHealthRes.json();
    const serializedHealth = JSON.stringify(healthJson);
    expect(healthJson.status).toBe('healthy');
    expect(serializedHealth).not.toContain('postgres://');
    expect(serializedHealth).not.toContain('sk_test_');
    expect(serializedHealth).not.toContain('sk_live_');
    expect(serializedHealth).not.toContain('AUTH_SECRET=');

    expect((await guestIdGet(makeJsonReq('http://localhost/api/staff/reception/guest-id/reg_fake', 'GET', undefined, techCookie), { params: Promise.resolve({ registrationId: 'reg_fake' }) })).status).toBe(403);
    expect((await saPaymentsPost(makeJsonReq('http://localhost/api/super-admin/payments', 'POST', { action: 'update_platform_bank', bankName: 'Hack' }, techCookie))).status).toBe(403);
    expect((await saPlansGet(makeJsonReq('http://localhost/api/super-admin/plans', 'GET', undefined, techCookie))).status).toBe(403);
    expect((await saEmailsGet(makeJsonReq('http://localhost/api/super-admin/emails', 'GET', undefined, techCookie))).status).toBe(403);
    expect((await rootStaffPost(makeJsonReq('http://localhost/api/root-control/staff', 'POST', { email: 'x@gnv.test', fullName: 'X', roleSlugOrId: 'support_admin', password: 'StrongTemp#Pass2027!' }, techCookie))).status).toBe(403);
    expect((await rootGovernancePost(makeJsonReq('http://localhost/api/root-control/governance', 'POST', { action: 'restrict_business', businessId: sampleBizId, reason: 'No auth' }, techCookie))).status).toBe(403);

    // Billing Admin: receives invoice & subscription summary WITHOUT gateway keys, bank admin config, audit logs, or write actions
    const billOvRes = await saOverviewRoute(makeJsonReq('http://localhost/api/super-admin/overview', 'GET', undefined, billingCookie));
    expect(billOvRes.status).toBe(200);
    const billOv = await billOvRes.json();
    expect(Array.isArray(billOv.outstandingInvoices)).toBe(true);
    expect(Array.isArray(billOv.payments)).toBe(true);
    expect(billOv.platformGateways).toBeUndefined();
    expect(billOv.platformBank).toBeUndefined();
    expect(billOv.productionReadiness).toBeUndefined();
    expect(billOv.auditLogs).toEqual([]);

    expect((await saPaymentsPost(makeJsonReq('http://localhost/api/super-admin/payments', 'POST', { action: 'update_platform_gateway', provider: 'paystack', mode: 'test', publicKey: 'pk_test_hack' }, billingCookie))).status).toBe(403);
    expect((await saPlansPost(makeJsonReq('http://localhost/api/super-admin/plans', 'POST', { code: 'hack', name: 'Hack', annualPrice: 1 }, billingCookie))).status).toBe(403);
    expect((await saBizPatch(makeJsonReq(`http://localhost/api/super-admin/businesses/${sampleBizId}`, 'PATCH', { action: 'suspend', reason: 'Attempt bypass' }, billingCookie), { params: Promise.resolve({ id: sampleBizId }) })).status).toBe(403);

    // Operations Admin: business verification permitted, billing/suspension/restriction/deletion/override denied
    const opsBizRes = await saBizGet(makeJsonReq(`http://localhost/api/super-admin/businesses/${sampleBizId}`, 'GET', undefined, opsCookie), { params: Promise.resolve({ id: sampleBizId }) });
    expect(opsBizRes.status).toBe(200);
    const opsBizJson = await opsBizRes.json();
    expect(opsBizJson.invoices).toEqual([]);
    expect(opsBizJson.payments).toEqual([]);
    expect((await saBizPatch(makeJsonReq(`http://localhost/api/super-admin/businesses/${sampleBizId}`, 'PATCH', { action: 'suspend', reason: 'Ops suspend attempt' }, opsCookie), { params: Promise.resolve({ id: sampleBizId }) })).status).toBe(403);
    expect((await rootGovernancePost(makeJsonReq('http://localhost/api/root-control/governance', 'POST', { action: 'restrict_business', businessId: sampleBizId, reason: 'Ops restrict attempt' }, opsCookie))).status).toBe(403);
    expect((await rootGovernancePost(makeJsonReq('http://localhost/api/root-control/governance', 'POST', { action: 'request_business_deletion', businessId: sampleBizId, reason: 'Ops deletion request attempt' }, opsCookie))).status).toBe(403);
  });

  it('6. Enforces Super Admin cross-team ticket/staff isolation, expired/revoked/reused invite tokens, deactivated accounts & session revocation', async () => {
    const db = await getDb();
    // Root creates a second independent Super Admin (SA2)
    const sa2Email = 'sa2.stage2@hospitalityos.ng';
    const sa2Pw = 'Super2Stage2#Secure!2027';
    const sa2Create = await rootStaffPost(
      makeJsonReq(
        'http://localhost/api/root-control/staff',
        'POST',
        { email: sa2Email, fullName: 'Ngozi Second SuperAdmin', roleSlugOrId: 'super_admin', password: sa2Pw, requirePasswordChange: false },
        rootCookie
      )
    );
    expect(sa2Create.status).toBe(201);
    const sa2UserId = (await sa2Create.json()).staff.userId;
    const sa2Cookie = (await loginPlatformAdminWithMfaInTest(sa2Email, sa2Pw, { portal: 'gnv_staff' })).cookie;

    // Create a fresh ticket assigned to SA2 team
    const t2Res = await customerSupportPost(
      makeJsonReq('http://localhost/api/support', 'POST', { subject: 'SA2 private team ticket', category: 'general', priority: 'normal', message: 'Team 2 inquiry' }, ceoCookie)
    );
    const t2Id = (await t2Res.json()).id;
    expect(
      (await rootTicketsPost(makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'assign', ticketId: t2Id, assigneeUserId: sa2UserId }, sa2Cookie))).status
    ).toBe(200);

    // SA1 (non-cross-team) cannot see SA2 team staff, SA2, Root Admin, or SA2 team tickets
    const sa1Ws = await (await rootOverviewRoute(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, saCookie))).json();
    const sa1StaffIds = (sa1Ws.staff as Array<{ user_id: string }>).map((s) => s.user_id);
    expect(sa1StaffIds).not.toContain(sa2UserId);
    expect(sa1StaffIds.some((id) => id.startsWith('usr_root'))).toBe(false);
    const sa1TicketIds = (sa1Ws.tickets as Array<{ id: string }>).map((t) => t.id);
    expect(sa1TicketIds).not.toContain(t2Id);
    expect(
      (await rootTicketsPost(makeJsonReq('http://localhost/api/root-control/tickets', 'POST', { action: 'reply', ticketId: t2Id, message: 'Cross-team intrusion' }, saCookie))).status
    ).toBe(403);

    // Root Admin CAN see all teams, SA1, SA2, and SA2 tickets
    const rootWs = await (await rootOverviewRoute(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, rootCookie))).json();
    expect((rootWs.staff as Array<{ user_id: string }>).map((s) => s.user_id)).toEqual(expect.arrayContaining([saUserId, sa2UserId]));
    expect((rootWs.tickets as Array<{ id: string }>).map((t) => t.id)).toContain(t2Id);

    // Expired invitation token rejected (410) & revoked invitation token rejected (400) & reused token rejected (400)
    const expInv = await rootStaffPost(
      makeJsonReq('http://localhost/api/root-control/staff', 'POST', { mode: 'invite', email: 'expired.spec@hospitalityos.ng', fullName: 'Expired Spec', roleSlugOrId: 'support_admin', ttlHours: 1 }, sa2Cookie)
    );
    expect(expInv.status).toBe(201);
    const expInvId = (await expInv.json()).invitation.invitationId;
    const expToken = capturedInvites.find((e) => e.invitationId === expInvId)!.rawToken;
    await db.prepare(`UPDATE platform_staff_invitations SET expires_at = ? WHERE id = ?`).run('2020-01-01T00:00:00.000Z', expInvId);
    expect((await inviteAcceptPost(makeJsonReq('http://localhost/api/root-control/invitations/accept', 'POST', { token: expToken, password: 'ValidStrong#Password2027!' }))).status).toBe(410);

    const revInv = await rootStaffPost(
      makeJsonReq('http://localhost/api/root-control/staff', 'POST', { mode: 'invite', email: 'revoked.spec@hospitalityos.ng', fullName: 'Revoked Spec', roleSlugOrId: 'support_admin', ttlHours: 24 }, sa2Cookie)
    );
    const revInvId = (await revInv.json()).invitation.invitationId;
    const revToken = capturedInvites.find((e) => e.invitationId === revInvId)!.rawToken;
    expect((await rootInvitesPatch(makeJsonReq('http://localhost/api/root-control/invitations', 'PATCH', { action: 'revoke', invitationId: revInvId, reason: 'Withdrawn' }, sa2Cookie))).status).toBe(200);
    expect((await inviteAcceptPost(makeJsonReq('http://localhost/api/root-control/invitations/accept', 'POST', { token: revToken, password: 'ValidStrong#Password2027!' }))).status).toBe(400);

    // Reusing already accepted invitation token rejected (400)
    const reusedToken = capturedInvites.find((e) => e.email === 'support.invitee@hospitalityos.ng' && e.action === 'resend')!.rawToken;
    expect((await inviteAcceptPost(makeJsonReq('http://localhost/api/root-control/invitations/accept', 'POST', { token: reusedToken, password: 'ValidStrong#Password2027!' }))).status).toBe(400);

    // Deactivated account cannot log in (403) and revoked session returns 401 immediately
    const deactRes = await rootStaffPatch(
      makeJsonReq(`http://localhost/api/root-control/staff/${sa2UserId}`, 'PATCH', { action: 'update_status', status: 'deactivated', reason: 'Offboarded' }, rootCookie),
      { params: Promise.resolve({ id: sa2UserId }) }
    );
    expect(deactRes.status).toBe(200);
    expect((await rootOverviewRoute(makeJsonReq('http://localhost/api/root-control/overview', 'GET', undefined, sa2Cookie))).status).toBe(401);
    expect((await loginRoute(makeJsonReq('http://localhost/api/auth/login', 'POST', { email: sa2Email, password: sa2Pw, portal: 'gnv_staff' }))).status).toBe(403);
  });
});
