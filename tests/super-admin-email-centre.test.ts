import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-email-centre-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.RESEND_API_KEY = 'test-resend-placeholder';
process.env.RESEND_WEBHOOK_SECRET = `whsec_${crypto.randomBytes(32).toString('base64')}`;

import { closeDbForTest, getDb } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as superAdminEmailsGet, POST as superAdminEmailsPost } from '@/app/api/super-admin/emails/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { GET as managerEmailPrefsGet, POST as managerEmailPrefsPost } from '@/app/api/manager/email-preferences/route';
import { GET as publicEmailPrefsGet } from '@/app/api/public/email-preferences/route';
import { POST as emailWebhookPost } from '@/app/api/webhooks/email/[provider]/route';
import { runEmailCentreSweep } from '@/lib/email/centre';
import { runSubscriptionLifecycleSweep } from '@/lib/saas/maintenance';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string, headers?: Record<string, string>) {
  const h: Record<string, string> = { 'content-type': 'application/json', ...(headers || {}) };
  if (cookie) h.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function signSvixHeaders(rawBody: string, secret: string) {
  const svixId = `msg_${Date.now()}`;
  const svixTs = String(Math.floor(Date.now() / 1000));
  const clean = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const sig = crypto
    .createHmac('sha256', Buffer.from(clean, 'base64'))
    .update(`${svixId}.${svixTs}.${rawBody}`)
    .digest('base64');
  return {
    'svix-id': svixId,
    'svix-timestamp': svixTs,
    'svix-signature': `v1,${sig}`,
  };
}

describe('HOSPITALITY OS — Super Admin Central Email Communication & Subscription Reminder Centre', () => {
  let superAdminCookie = '';
  let supportAdminCookie = '';

  let biz1Id = '';
  let biz1Cookie = '';
  let biz2Id = '';
  let biz2Cookie = '';
  let biz3Id = '';

  const sentPayloads: Array<{ to: string[]; subject: string; html: string; text: string }> = [];
  let failNextSend = false;
  let msgSeq = 0;

  beforeAll(async () => {
    // Intercept Resend REST API deterministically so we inspect exact outbound payloads, privacy & retry states
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://api.resend.com/emails') {
        if (failNextSend) {
          failNextSend = false;
          return new Response('Temporary SMTP/Resend 503 outage', { status: 503 });
        }
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          to: string[];
          subject: string;
          html: string;
          text: string;
        };
        sentPayloads.push(parsed);
        msgSeq += 1;
        return new Response(JSON.stringify({ id: `re_msg_${msgSeq}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected external fetch in test: ${url}`);
    });

    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    const supLogin = await loginPlatformAdminWithMfaInTest(
      'supportadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(supLogin.status).toBe(200);
    supportAdminCookie = supLogin.cookie;

    // Register Business 1 (Active Enterprise)
    const r1 = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Savanna Royal Hotel',
        category: 'Hotels',
        businessEmail: 'contact@savannaroyal.test',
        phone: '+2348011111111',
        address: '15 Admiralty Way',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Adaeze Savanna',
        ownerEmail: 'ceo@savannaroyal.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    biz1Id = (await r1.json()).business.id;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@savannaroyal.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${biz1Id}`, 'PATCH', {
        action: 'activate',
        extendDays: 365,
        reason: 'Email test 1',
      }, superAdminCookie),
      { params: Promise.resolve({ id: biz1Id }) }
    );
    await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${biz1Id}`, 'PATCH', {
        action: 'change_plan',
        planCode: 'enterprise',
        reason: 'Assign enterprise plan for test',
      }, superAdminCookie),
      { params: Promise.resolve({ id: biz1Id }) }
    );
    biz1Cookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@savannaroyal.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Register Business 2 (Active Professional)
    const r2 = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Bistro Lagoon Enugu',
        category: 'Restaurants',
        businessEmail: 'hello@bistrolagoon.test',
        phone: '+2348022222222',
        address: '8 Ogui Road',
        city: 'Enugu',
        state: 'Enugu',
        country: 'Nigeria',
        ownerName: 'Chidi Lagoon',
        ownerEmail: 'ceo@bistrolagoon.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    biz2Id = (await r2.json()).business.id;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@bistrolagoon.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${biz2Id}`, 'PATCH', {
        action: 'activate',
        extendDays: 365,
        reason: 'Email test 2',
      }, superAdminCookie),
      { params: Promise.resolve({ id: biz2Id }) }
    );
    await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${biz2Id}`, 'PATCH', {
        action: 'change_plan',
        planCode: 'professional',
        reason: 'Assign professional plan for test',
      }, superAdminCookie),
      { params: Promise.resolve({ id: biz2Id }) }
    );
    biz2Cookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@bistrolagoon.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Register Business 3 (Essential — Pending/Expired tests)
    const r3 = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Kano Crest Lounge',
        category: 'Lounges',
        businessEmail: 'owner@kanocrest.test',
        phone: '+2348033333333',
        address: '3 Ahmadu Bello Way',
        city: 'Kano',
        state: 'Kano',
        country: 'Nigeria',
        ownerName: 'Ibrahim Crest',
        ownerEmail: 'ceo@kanocrest.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    biz3Id = (await r3.json()).business.id;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@kanocrest.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${biz3Id}`, 'PATCH', {
        action: 'activate',
        extendDays: 365,
        reason: 'Email test 3',
      }, superAdminCookie),
      { params: Promise.resolve({ id: biz3Id }) }
    );
    await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${biz3Id}`, 'PATCH', {
        action: 'change_plan',
        planCode: 'essential',
        reason: 'Assign essential plan for test',
      }, superAdminCookie),
      { params: Promise.resolve({ id: biz3Id }) }
    );
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.rmSync(TEST_DB_PATH, { force: true });
    }
  });

  it('1 & 15. Auto-populates Business Email Directory without duplicates & blocks non-Super-Admin broadcasts', async () => {
    // Ordinary business CEO & Support Admin are blocked from broadcasting
    const ceoBlocked = await superAdminEmailsGet(
      makeJsonReq('http://localhost/api/super-admin/emails', 'GET', undefined, biz1Cookie)
    );
    expect(ceoBlocked.status).toBe(403);

    const supportBroadcastBlocked = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        { action: 'send_now', subject: 'Unauthorized', bodyHtml: '<p>Bad</p>' },
        supportAdminCookie
      )
    );
    expect(supportBroadcastBlocked.status).toBe(403);

    // Directory includes all 3 newly registered businesses with verified status & zero duplicates
    const dirRes = await superAdminEmailsGet(
      makeJsonReq('http://localhost/api/super-admin/emails', 'GET', undefined, superAdminCookie)
    );
    expect(dirRes.status).toBe(200);
    const dirJson = await dirRes.json();
    expect(dirJson.stats.totalBusinesses).toBe(3);
    expect(dirJson.directory.filter((d: { businessId: string }) => d.businessId === biz1Id).length).toBe(1);
    const sav = dirJson.directory.find((d: { businessId: string }) => d.businessId === biz1Id);
    expect(sav.email).toBe('contact@savannaroyal.test');
    expect(sav.emailVerified).toBe(true);
    expect(sav.subscriptionPlanCode).toBe('enterprise');
  });

  it('2-5. Sends test email, broadcasts personalized bulk emails privately (no exposed recipient list), and filters audiences', async () => {
    sentPayloads.length = 0;

    // #2: Send Test Email to App Owner
    const testRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'send_test',
          toEmail: 'superadmin@gnvworldwide.com',
          category: 'platform_updates',
          subject: 'v2.5 Smart Menu Launch',
          bodyHtml: '<p>Dear {{business_name}}, check out our new release.</p>',
        },
        superAdminCookie
      )
    );
    expect(testRes.status).toBe(200);
    const testJson = await testRes.json();
    expect(testJson.result.status).toBe('accepted');
    expect(sentPayloads[sentPayloads.length - 1].to).toEqual(['superadmin@gnvworldwide.com']);

    // #5: Preview audience count filtered by Enterprise plan
    const previewEnterprise = await superAdminEmailsGet(
      makeJsonReq(
        'http://localhost/api/super-admin/emails?action=preview_audience&audienceType=plan&planCode=enterprise&category=announcements',
        'GET',
        undefined,
        superAdminCookie
      )
    );
    expect((await previewEnterprise.json()).recipientCount).toBe(1);

    // Business 2 opts out of optional platform updates via one-click unsubscribe token
    const db = await getDb();
    const b2Contact = (await db
      .prepare(`SELECT unsubscribe_token FROM business_email_contacts WHERE business_id = ?`)
      .get(biz2Id)) as { unsubscribe_token: string };
    const unsubRes = await publicEmailPrefsGet(
      makeJsonReq(`http://localhost/api/public/email-preferences?token=${b2Contact.unsubscribe_token}`, 'GET')
    );
    expect(unsubRes.status).toBe(200);

    // #3 & #4: Broadcast optional 'platform_updates' to all eligible -> Business 1 & 3 receive individual personalized emails; Business 2 opted out cleanly!
    sentPayloads.length = 0;
    const broadcastRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'send_now',
          title: 'Product Upgrade Broadcast',
          category: 'platform_updates',
          audienceType: 'all',
          subject: 'Hello {{business_name}} — New Hospitality Features',
          bodyHtml: '<p>Dear <strong>{{business_name}}</strong>, enjoy new POS tools on {{plan_name}}.</p>',
        },
        superAdminCookie
      )
    );
    expect(broadcastRes.status).toBe(200);
    const camp = (await broadcastRes.json()).campaign;
    expect(camp.total_recipients).toBe(2); // Business 1 + Business 3 (Business 2 opted out of optional updates!)
    expect(camp.accepted_count).toBe(2);
    expect(sentPayloads.length).toBe(2);
    // Privacy check: each API call has strictly ONE recipient in `to`!
    expect(sentPayloads.every((p) => p.to.length === 1)).toBe(true);
    expect(sentPayloads.some((p) => p.to[0] === 'contact@savannaroyal.test' && p.subject.includes('Savanna Royal Hotel'))).toBe(true);
    expect(sentPayloads.some((p) => p.to[0] === 'hello@bistrolagoon.test')).toBe(false);

    // Mandatory Maintenance notice STILL delivers to Business 2 even though Business 2 opted out of promotional updates!
    sentPayloads.length = 0;
    const maintRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'send_now',
          title: 'Scheduled Maintenance Window',
          category: 'maintenance',
          audienceType: 'all',
          subject: 'Maintenance Notice for {{business_name}}',
          bodyHtml: '<p>Dear {{business_name}}, database upgrade window below.</p>',
          maintenanceMeta: {
            date: '2026-12-27',
            time: '02:00 WAT',
            duration: '30 mins',
            affectedServices: 'Cloud Reporting',
          },
        },
        superAdminCookie
      )
    );
    expect(maintRes.status).toBe(200);
    expect((await maintRes.json()).campaign.total_recipients).toBe(3);
    expect(sentPayloads.length).toBe(3);
  });

  it('6 & 7. Schedules future campaign, cancels before processing, and executes due scheduled campaign autonomously', async () => {
    sentPayloads.length = 0;

    // Schedule Camp A -> cancel before due time
    const schedCancelRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'schedule_campaign',
          title: 'Cancelled Campaign',
          category: 'announcements',
          audienceType: 'all',
          subject: 'Should Not Send',
          bodyHtml: '<p>Cancelled</p>',
          scheduledFor: new Date(Date.now() - 1000).toISOString(),
        },
        superAdminCookie
      )
    );
    const campCancelId = (await schedCancelRes.json()).campaign.id;

    const cancelRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        { action: 'cancel_campaign', campaignId: campCancelId },
        superAdminCookie
      )
    );
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json()).status).toBe('cancelled');

    // Schedule Camp B (due now) -> runEmailCentreSweep fires it automatically!
    const schedDueRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'schedule_campaign',
          title: 'Due Scheduled Announcement',
          category: 'announcements',
          audienceType: 'selected',
          audienceFilter: { businessIds: [biz1Id] },
          subject: 'Scheduled Hello {{business_name}}',
          bodyHtml: '<p>Scheduled delivery test.</p>',
          scheduledFor: '2026-12-18T00:00:00.000Z',
        },
        superAdminCookie
      )
    );
    const dueCampId = (await schedDueRes.json()).campaign.id;

    const db = await getDb();
    const sweep = await runEmailCentreSweep(db, new Date('2026-12-18T09:00:00.000Z'));
    expect(sweep.campaignsTriggered).toBe(1);
    expect(sentPayloads.length).toBe(1);
    expect(sentPayloads[0].subject).toContain('Savanna Royal Hotel');

    const cancelledRow = (await db.prepare(`SELECT status FROM email_campaigns WHERE id = ?`).get(campCancelId)) as { status: string };
    const dueRow = (await db.prepare(`SELECT status, accepted_count FROM email_campaigns WHERE id = ?`).get(dueCampId)) as {
      status: string;
      accepted_count: number;
    };
    expect(cancelledRow.status).toBe('cancelled');
    expect(dueRow.status).toBe('sent');
    expect(dueRow.accepted_count).toBe(1);
  });

  it('8 & 9. Handles Resend signed delivery/bounce webhooks and failed-email retries', async () => {
    sentPayloads.length = 0;
    // Simulate first delivery failing with 503 outage for Biz 3, succeeding for Biz 1
    failNextSend = true;

    const partialRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        {
          action: 'send_now',
          title: 'Retry & Webhook Campaign',
          category: 'announcements',
          audienceType: 'selected',
          audienceFilter: { businessIds: [biz1Id, biz3Id] },
          subject: 'Status Tracking Check',
          bodyHtml: '<p>Tracking delivery & bounces.</p>',
        },
        superAdminCookie
      )
    );
    const partialCamp = (await partialRes.json()).campaign;
    expect(partialCamp.status).toBe('partially_delivered');
    expect(partialCamp.failed_count).toBe(1);
    expect(partialCamp.accepted_count).toBe(1);

    // #9: Retry failed delivery -> succeeds cleanly!
    const retryRes = await superAdminEmailsPost(
      makeJsonReq(
        'http://localhost/api/super-admin/emails',
        'POST',
        { action: 'retry_failed', campaignId: partialCamp.id },
        superAdminCookie
      )
    );
    expect(retryRes.status).toBe(200);
    const retryJson = await retryRes.json();
    expect(retryJson.retried).toBe(1);
    expect(retryJson.accepted).toBe(1);

    const db = await getDb();
    const logs = (await db
      .prepare(`SELECT id, provider_message_id, recipient_email, status, retry_count FROM email_delivery_logs WHERE campaign_id = ?`)
      .all(partialCamp.id)) as Array<{
      id: string;
      provider_message_id: string;
      recipient_email: string;
      status: string;
      retry_count: number;
    }>;
    expect(logs.every((l) => l.status === 'accepted')).toBe(true);
    const retriedLog = logs.find((l) => l.retry_count === 1);
    expect(retriedLog).toBeTruthy();

    // #8: Webhook signature validation rejects invalid signature
    const badWebhook = await emailWebhookPost(
      makeJsonReq('http://localhost/api/webhooks/email/resend', 'POST', { type: 'email.delivered' }, undefined, {
        'svix-id': 'msg_bad',
        'svix-timestamp': '12345',
        'svix-signature': 'v1,invalid',
      }),
      { params: Promise.resolve({ provider: 'resend' }) }
    );
    expect(badWebhook.status).toBe(401);

    // Signed delivered webhook marks log #1 delivered
    const delivPayload = JSON.stringify({
      type: 'email.delivered',
      data: { email_id: logs[0].provider_message_id, to: [logs[0].recipient_email] },
    });
    const goodDeliv = await emailWebhookPost(
      new NextRequest('http://localhost/api/webhooks/email/resend', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...signSvixHeaders(delivPayload, process.env.RESEND_WEBHOOK_SECRET!) },
        body: delivPayload,
      }),
      { params: Promise.resolve({ provider: 'resend' }) }
    );
    expect(goodDeliv.status).toBe(200);

    // Signed bounce webhook marks log #2 bounced + suppresses address!
    const bouncePayload = JSON.stringify({
      type: 'email.bounced',
      data: { email_id: logs[1].provider_message_id, to: [logs[1].recipient_email], bounce: { message: '550 5.1.1 User unknown' } },
    });
    const goodBounce = await emailWebhookPost(
      new NextRequest('http://localhost/api/webhooks/email/resend', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...signSvixHeaders(bouncePayload, process.env.RESEND_WEBHOOK_SECRET!) },
        body: bouncePayload,
      }),
      { params: Promise.resolve({ provider: 'resend' }) }
    );
    expect(goodBounce.status).toBe(200);

    const updatedCamp = (await db
      .prepare(`SELECT delivered_count, bounced_count, status FROM email_campaigns WHERE id = ?`)
      .get(partialCamp.id)) as { delivered_count: number; bounced_count: number; status: string };
    expect(updatedCamp.delivered_count).toBe(1);
    expect(updatedCamp.bounced_count).toBe(1);
    expect(updatedCamp.status).toBe('partially_delivered');

    // Business 1 manager can add an extra recipient cleanly
    const addExtra = await managerEmailPrefsPost(
      makeJsonReq(
        'http://localhost/api/manager/email-preferences',
        'POST',
        { action: 'add_recipient', email: 'finance@savannaroyal.test', recipientName: 'Finance Desk' },
        biz1Cookie
      )
    );
    expect(addExtra.status).toBe(201);
    const biz1Prefs = await (
      await managerEmailPrefsGet(makeJsonReq('http://localhost/api/manager/email-preferences', 'GET', undefined, biz1Cookie))
    ).json();
    expect(biz1Prefs.contacts.some((c: { email: string }) => c.email === 'finance@savannaroyal.test')).toBe(true);
  });

  it('10-13. Subscription expiry reminders fire at 30d, 14d, 7d, 3d, 1d, 0d & post-expiry, prevent duplicates & stop on renewal', async () => {
    const db = await getDb();
    sentPayloads.length = 0;

    // Set Biz 2 subscription expiry to an exact deterministic future date 2027-06-01T12:00:00Z
    const expiryIso = '2027-06-01T12:00:00.000Z';
    const graceEndsIso = '2027-06-08T12:00:00.000Z';
    await db
      .prepare(`UPDATE subscriptions SET status = 'active', expires_at = ?, grace_ends_at = ?, last_reminder_stage = '' WHERE business_id = ?`)
      .run(expiryIso, graceEndsIso, biz2Id);

    const checkInterval = async (dateStr: string, expectedField: keyof Awaited<ReturnType<typeof runSubscriptionLifecycleSweep>>) => {
      const ref = new Date(dateStr);
      const r1 = await runSubscriptionLifecycleSweep(db, ref);
      expect(r1[expectedField]).toBeGreaterThanOrEqual(1);
      // #13: Duplicate prevention — running the sweep again on the exact same day sends ZERO duplicate emails
      const r2 = await runSubscriptionLifecycleSweep(db, ref);
      expect(r2[expectedField]).toBe(0);
    };

    await checkInterval('2027-05-02T10:00:00Z', 'reminders30d'); // 30 days left
    await checkInterval('2027-05-18T10:00:00Z', 'reminders14d'); // 14 days left
    await checkInterval('2027-05-25T10:00:00Z', 'reminders7d');  // 7 days left
    await checkInterval('2027-05-29T10:00:00Z', 'reminders3d');  // 3 days left
    await checkInterval('2027-05-31T10:00:00Z', 'reminders1d');  // 1 day left
    await checkInterval('2027-06-01T10:00:00Z', 'reminders0d');  // 0 days (Expiry date!)

    // #12: After grace ends -> transitions to expired and sends post-expiry renewal email!
    await checkInterval('2027-06-09T10:00:00Z', 'remindersPostExpiry');

    // #11: Renew Biz 2 subscription -> expiry resets to new year & last_reminder_stage = '' -> running sweep stops old reminders!
    const renRes = await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${biz2Id}`, 'PATCH', {
        action: 'activate',
        reason: 'Annual renewal paid',
      }, superAdminCookie),
      { params: Promise.resolve({ id: biz2Id }) }
    );
    expect(renRes.status).toBe(200);
    const afterRenewSweep = await runSubscriptionLifecycleSweep(db, new Date('2027-06-10T10:00:00Z'));
    expect(afterRenewSweep.reminders30d).toBe(0);
    expect(afterRenewSweep.remindersPostExpiry).toBe(0);
  });
});
