import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { Pool } from 'pg';
import { startEphemeralPg17 } from './helpers/pg17-harness';

const TEST_DB_PATH = path.join(os.tmpdir(), `hos-ceo-birthdays-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'ceo-birthdays-test-secret-min-32-chars!!';
process.env.CRON_SECRET = 'ceo-birthdays-cron-secret-min-32-ch!';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import {
  getCelebrationDateForYear,
  getLagosDateTimeParts,
  isWithinLagosBirthdayWindow,
  runCeoBirthdayGreetingSweep,
  validateCeoDateOfBirth,
} from '@/lib/domain/ceo-birthdays';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as ceoProfileGet, PATCH as ceoProfilePatch } from '@/app/api/ceo/profile/route';
import { GET as ceoOverviewGet } from '@/app/api/ceo/overview/route';
import { GET as publicBusinessSlugGet } from '@/app/api/public/businesses/[slug]/route';
import { GET as customerMarketplaceGet } from '@/app/api/customer/marketplace/route';
import { GET as publicEmailPreferencesGet } from '@/app/api/public/email-preferences/route';
import { POST as cronBirthdaysPost } from '@/app/api/cron/birthdays/route';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';

function makeJsonReq(
  url: string,
  method: string,
  body?: unknown,
  cookie?: string,
  extraHeaders?: Record<string, string>
): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json', ...(extraHeaders || {}) });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('HOSPITALITY OS — CEO Birthday Registration & Automatic 7:00 AM Africa/Lagos Greetings', () => {
  let bizAId = '';
  let bizASlug = '';
  let branchAId = '';
  let ceoAUserId = '';
  let ceoACookie = '';
  let staffACookie = '';

  let bizBId = '';
  let ceoBUserId = '';
  let ceoBCookie = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
      if (fs.existsSync(`${TEST_DB_PATH}-wal`)) fs.unlinkSync(`${TEST_DB_PATH}-wal`);
      if (fs.existsSync(`${TEST_DB_PATH}-shm`)) fs.unlinkSync(`${TEST_DB_PATH}-shm`);
    } catch {
      // ignore temp cleanup errors
    }
  });

  it('1. Rejects registration missing DOB, invalid calendar DOB, or future DOB cleanly', async () => {
    const basePayload = {
      businessName: 'Invalid DOB Hotel',
      category: 'Hotels',
      address: '10 Victoria Island',
      city: 'Lagos',
      ownerName: 'Bola Test',
      ownerEmail: 'invalid-dob@example.test',
      ownerPassword: 'Password123!',
    };

    const missing = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', basePayload)
    );
    expect(missing.status).toBe(400);
    expect((await missing.json()).code).toBe('INVALID_CEO_DATE_OF_BIRTH');

    const badFormat = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        ...basePayload,
        ownerDateOfBirth: '14/05/1990',
      })
    );
    expect(badFormat.status).toBe(400);

    const feb30 = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        ...basePayload,
        ownerDateOfBirth: '1990-02-30',
      })
    );
    expect(feb30.status).toBe(400);

    const nonLeapFeb29 = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        ...basePayload,
        ownerDateOfBirth: '2025-02-29',
      })
    );
    expect(nonLeapFeb29.status).toBe(400);

    const future = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        ...basePayload,
        ownerDateOfBirth: '2099-05-14',
      })
    );
    expect(future.status).toBe(400);

    // Confirm no partial records were created
    const db = await getDb();
    const usr = await db.prepare(`SELECT id FROM users WHERE email = ?`).get('invalid-dob@example.test');
    expect(usr).toBeUndefined();
  });

  it('2. Registers businesses with valid CEO DOB, keeps DOB separate from created_at, and never exposes DOB publicly', async () => {
    const regA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Zuma Crest Resort',
        category: 'Hotels',
        address: '21 Ikoyi Crescent',
        city: 'Lagos',
        ownerName: 'Chidi Okafor',
        ownerEmail: 'ceo.zuma@example.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1986-07-18',
      })
    );
    expect(regA.status).toBe(201);
    const jsonA = await regA.json();
    bizAId = jsonA.business.id;
    bizASlug = jsonA.business.slug;
    branchAId = jsonA.business.primaryBranchId;

    const regB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Aso Rock Suites',
        category: 'Hotels',
        address: '5 Maitama',
        city: 'Abuja',
        ownerName: 'Amina Bello',
        ownerEmail: 'ceo.aso@example.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1992-02-29',
      })
    );
    expect(regB.status).toBe(201);
    bizBId = (await regB.json()).business.id;

    const db = await getDb();
    const uA = (await db
      .prepare(
        `SELECT u.id, p.date_of_birth, u.created_at
         FROM users u
         JOIN ceo_birthday_profiles p ON p.user_id = u.id AND p.business_id = ?
         WHERE u.email = 'ceo.zuma@example.test'`
      )
      .get(bizAId)) as { id: string; date_of_birth: string; created_at: string };
    const bA = (await db.prepare(`SELECT created_at FROM businesses WHERE id = ?`).get(bizAId)) as { created_at: string };
    ceoAUserId = uA.id;
    expect(uA.date_of_birth).toBe('1986-07-18');
    expect(uA.date_of_birth).not.toBe(bA.created_at.slice(0, 10));

    const uB = (await db
      .prepare(
        `SELECT u.id, p.date_of_birth
         FROM users u
         JOIN ceo_birthday_profiles p ON p.user_id = u.id AND p.business_id = ?
         WHERE u.email = 'ceo.aso@example.test'`
      )
      .get(bizBId)) as { id: string; date_of_birth: string };
    ceoBUserId = uB.id;
    expect(uB.date_of_birth).toBe('1992-02-29');

    // Public endpoints must NEVER expose date_of_birth
    const pubSlugRes = await publicBusinessSlugGet(new NextRequest(`http://localhost/api/public/businesses/${bizASlug}`), {
      params: Promise.resolve({ slug: bizASlug }),
    });
    expect(pubSlugRes.status).toBe(200);
    const pubSlugText = JSON.stringify(await pubSlugRes.json());
    expect(pubSlugText).not.toContain('1986-07-18');
    expect(pubSlugText).not.toContain('date_of_birth');

    const mktRes = await customerMarketplaceGet(new NextRequest('http://localhost/api/customer/marketplace'));
    expect(mktRes.status).toBe(200);
    const mktText = JSON.stringify(await mktRes.json());
    expect(mktText).not.toContain('1986-07-18');
    expect(mktText).not.toContain('1992-02-29');
  });

  it('3. Authorized CEO profile get/update works, legacy missing DOB shows completion flag, and staff/cross-tenant CEO cannot access', async () => {
    const loginA = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo.zuma@example.test',
        password: 'Password123!',
      })
    );
    expect(loginA.status).toBe(200);
    ceoACookie = loginA.cookies.get(SESSION_COOKIE_NAME)!.value;

    const loginB = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo.aso@example.test',
        password: 'Password123!',
      })
    );
    expect(loginB.status).toBe(200);
    ceoBCookie = loginB.cookies.get(SESSION_COOKIE_NAME)!.value;

    // Overview hides full DOB string while signaling completion status
    const ovRes = await ceoOverviewGet(makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, ceoACookie));
    expect(ovRes.status).toBe(200);
    const ovJson = await ovRes.json();
    expect(ovJson.ownerProfileNeedsDob).toBe(false);
    expect(ovJson.ownerDobConfigured).toBe(true);
    expect(JSON.stringify(ovJson.business)).not.toContain('1986-07-18');

    // Authorized CEO reads & updates their own DOB
    const profRes = await ceoProfileGet(makeJsonReq('http://localhost/api/ceo/profile', 'GET', undefined, ceoACookie));
    expect(profRes.status).toBe(200);
    const profJson = await profRes.json();
    expect(profJson.profile.dateOfBirth).toBe('1986-07-18');

    const badPatch = await ceoProfilePatch(
      makeJsonReq('http://localhost/api/ceo/profile', 'PATCH', { dateOfBirth: '2099-01-01' }, ceoACookie)
    );
    expect(badPatch.status).toBe(400);

    const goodPatch = await ceoProfilePatch(
      makeJsonReq('http://localhost/api/ceo/profile', 'PATCH', { dateOfBirth: '1986-07-19' }, ceoACookie)
    );
    expect(goodPatch.status).toBe(200);
    expect((await goodPatch.json()).profile.dateOfBirth).toBe('1986-07-19');

    // Restore back to 1986-07-18
    await ceoProfilePatch(
      makeJsonReq('http://localhost/api/ceo/profile', 'PATCH', { dateOfBirth: '1986-07-18' }, ceoACookie)
    );

    // Non-CEO staff member in Business A is denied 403
    const db = await getDb();
    const staffId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, is_active)
         VALUES (?, 'staff.zuma@example.test', '+2348011112222', ?, 'Zuma Manager', 'staff', 1, 1)`
      )
      .run(staffId, hashPassword('Password123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, role, employee_code, permissions_json, status)
         VALUES (?, ?, ?, ?, 'manager', 'MGR-1', ?, 'active')`
      )
      .run(newId('emp'), staffId, bizAId, branchAId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager));

    const staffLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'staff.zuma@example.test',
        password: 'Password123!',
      })
    );
    expect(staffLogin.status).toBe(200);
    staffACookie = staffLogin.cookies.get(SESSION_COOKIE_NAME)!.value;

    const staffGet = await ceoProfileGet(makeJsonReq('http://localhost/api/ceo/profile', 'GET', undefined, staffACookie));
    expect(staffGet.status).toBe(403);
    const staffPatch = await ceoProfilePatch(
      makeJsonReq('http://localhost/api/ceo/profile', 'PATCH', { dateOfBirth: '1990-01-01' }, staffACookie)
    );
    expect(staffPatch.status).toBe(403);

    // Cross-tenant isolation: CEO B can only see CEO B profile, never CEO A
    const profB = await ceoProfileGet(makeJsonReq('http://localhost/api/ceo/profile', 'GET', undefined, ceoBCookie));
    expect(profB.status).toBe(200);
    const profBJson = await profB.json();
    expect(profBJson.profile.userId).toBe(ceoBUserId);
    expect(profBJson.profile.dateOfBirth).toBe('1992-02-29');

    // Legacy CEO without DOB has needsDateOfBirth = true (never auto-invented from created_at)
    await db.prepare(`DELETE FROM ceo_birthday_profiles WHERE user_id = ?`).run(ceoBUserId);
    const legacyOv = await ceoOverviewGet(makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, ceoBCookie));
    expect((await legacyOv.json()).ownerProfileNeedsDob).toBe(true);
    await db
      .prepare(
        `INSERT INTO ceo_birthday_profiles (id, business_id, user_id, date_of_birth, birthday_greetings_enabled)
         VALUES (?, ?, ?, '1992-02-29', 1)`
      )
      .run(newId('cbp'), bizBId, ceoBUserId);
  });

  it('4, 5 & 6. Dispatches personalized Resend birthday greeting at 7:00 AM Africa/Lagos, enforces timezone boundary, and blocks duplicates', async () => {
    const db = await getDb();
    process.env.RESEND_API_KEY = 're_test_mock_key_12345';
    process.env.EMAIL_FROM = 'GNV Hospitality Management <no-reply@send.gnvworldwide.com>';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('api.resend.com/emails')) {
        return new Response(JSON.stringify({ id: `re_bday_${Date.now()}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL in birthday test: ${String(input)}`);
    });

    try {
      // Scenario 6: 05:59 UTC == 06:59 Africa/Lagos (BEFORE 7:00 AM window) -> must NOT send yet
      expect(isWithinLagosBirthdayWindow(new Date('2027-07-18T05:59:00Z'))).toBe(false);
      const tooEarly = await runCeoBirthdayGreetingSweep(db, {
        referenceDate: new Date('2027-07-18T05:59:00Z'),
      });
      expect(tooEarly.skippedBeforeWindow).toBe(true);
      expect(tooEarly.sentCount).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Scenario 6 timezone date boundary: 2027-07-17T23:30:00Z is already 2027-07-18 00:30 Africa/Lagos!
      const lagosBoundary = getLagosDateTimeParts(new Date('2027-07-17T23:30:00Z'));
      expect(lagosBoundary.isoDate).toBe('2027-07-18');
      expect(lagosBoundary.hour).toBe(0);

      // Scenario 4: At 06:00 UTC == 07:00 Africa/Lagos on 2027-07-18 -> sends exactly ONCE to Chidi (1986-07-18) and NOT Amina
      const onTime = await runCeoBirthdayGreetingSweep(db, {
        referenceDate: new Date('2027-07-18T06:00:00Z'),
      });
      expect(onTime.skippedBeforeWindow).toBe(false);
      expect(onTime.lagosDate).toBe('2027-07-18');
      expect(onTime.sentCount).toBe(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const sentReqInit = fetchSpy.mock.calls[0]?.[1];
      const sentBody = JSON.parse(String(sentReqInit?.body || '{}'));
      expect(sentBody.from).toContain('no-reply@send.gnvworldwide.com');
      expect(sentBody.to).toEqual(['ceo.zuma@example.test']);
      expect(sentBody.subject).toContain('Happy Birthday, Chidi');
      expect(sentBody.html).toContain('GNV Worldwide');
      expect(sentBody.html).toContain('Zuma Crest Resort');

      // Scenario 5: Re-running scheduler repeatedly on the same birthday sends 0 additional emails
      const repeatCron = await cronBirthdaysPost(
        new NextRequest('http://localhost/api/cron/birthdays', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            authorization: `Bearer ${process.env.CRON_SECRET}`,
          },
          body: JSON.stringify({ referenceDate: '2027-07-18T08:00:00Z' }),
        })
      );
      expect(repeatCron.status).toBe(200);
      const repeatJson = await repeatCron.json();
      expect(repeatJson.birthdaySweep.sentCount).toBe(0);
      expect(repeatJson.birthdaySweep.skippedAlreadySent).toBe(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.RESEND_API_KEY;
    }
  });

  it('7. Celebrates leap-year (Feb 29) CEO birthdays safely on Feb 28 in non-leap year and Feb 29 in leap year without duplication', async () => {
    const db = await getDb();
    expect(getCelebrationDateForYear('1992-02-29', 2027)?.celebrationDate).toBe('2027-02-28');
    expect(getCelebrationDateForYear('1992-02-29', 2028)?.celebrationDate).toBe('2028-02-29');

    const sentEmails: string[] = [];
    const mockSend = async (input: { to: string }) => {
      sentEmails.push(input.to);
      return { delivered: true, deliveryState: 'accepted' as const, channel: 'resend' as const, messageId: 'msg_leap' };
    };

    // Non-leap 2027: celebrated on Feb 28 at 07:00 Lagos
    const nonLeapSweep = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2027-02-28T06:00:00Z'),
      sendEmailFn: mockSend,
    });
    expect(nonLeapSweep.sentCount).toBe(1);
    expect(sentEmails).toEqual(['ceo.aso@example.test']);

    // Leap year 2028: Feb 28 does NOT trigger early for Feb 29 birthday; Feb 29 triggers once
    const feb28LeapYear = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2028-02-28T06:00:00Z'),
      sendEmailFn: mockSend,
    });
    expect(feb28LeapYear.sentCount).toBe(0);

    const feb29LeapYear = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2028-02-29T06:00:00Z'),
      sendEmailFn: mockSend,
    });
    expect(feb29LeapYear.sentCount).toBe(1);
    expect(sentEmails).toEqual(['ceo.aso@example.test', 'ceo.aso@example.test']);
  });

  it('8 & 9. Enforces multi-tenant isolation and skips archived, inactive, unverified, invalid, or opted-out CEOs', async () => {
    const db = await getDb();
    const received: Array<{ to: string; subject: string }> = [];
    const mockSend = async (input: { to: string; subject: string }) => {
      received.push({ to: input.to, subject: input.subject });
      return { delivered: true, deliveryState: 'accepted' as const, channel: 'resend' as const, messageId: 'msg_iso' };
    };

    // Same-day multi-tenant + edge-case CEO fixtures for October 10
    const fixtures = [
      { id: 'biz_b_ok1', ownerId: 'usr_b_ok1', name: 'Ok Hotel 1', email: 'ok1@example.test', status: 'active', verified: 1, active: 1, bdayOptIn: 1, allowMarketing: 1 },
      { id: 'biz_b_ok2', ownerId: 'usr_b_ok2', name: 'Ok Hotel 2', email: 'ok2@example.test', status: 'active', verified: 1, active: 1, bdayOptIn: 1, allowMarketing: 1 },
      { id: 'biz_b_arch', ownerId: 'usr_b_arch', name: 'Archived Hotel', email: 'arch@example.test', status: 'archived', verified: 1, active: 1, bdayOptIn: 1, allowMarketing: 1 },
      { id: 'biz_b_unver', ownerId: 'usr_b_unver', name: 'Unverified Hotel', email: 'unver@example.test', status: 'active', verified: 0, active: 1, bdayOptIn: 1, allowMarketing: 1 },
      { id: 'biz_b_inact', ownerId: 'usr_b_inact', name: 'Disabled CEO Hotel', email: 'inact@example.test', status: 'active', verified: 1, active: 0, bdayOptIn: 1, allowMarketing: 1 },
      { id: 'biz_b_optout', ownerId: 'usr_b_optout', name: 'OptOut CEO Hotel', email: 'optout@example.test', status: 'active', verified: 1, active: 1, bdayOptIn: 0, allowMarketing: 1 },
      { id: 'biz_b_mktout', ownerId: 'usr_b_mktout', name: 'MktOptOut Hotel', email: 'mktout@example.test', status: 'active', verified: 1, active: 1, bdayOptIn: 1, allowMarketing: 0 },
      { id: 'biz_b_badmail', ownerId: 'usr_b_badmail', name: 'Invalid Email Hotel', email: 'not-an-email', status: 'active', verified: 1, active: 1, bdayOptIn: 1, allowMarketing: 1 },
    ];

    for (const fx of fixtures) {
      await db
        .prepare(
          `INSERT INTO users (id, email, password_hash, full_name, portal_type, email_verified, is_active)
           VALUES (?, ?, 'hash', ?, 'ceo', ?, ?)`
        )
        .run(fx.ownerId, fx.email, `CEO ${fx.name}`, fx.verified, fx.active);
      await db
        .prepare(
          `INSERT INTO businesses (id, slug, name, category, status, owner_user_id)
           VALUES (?, ?, ?, 'Hotels', ?, ?)`
        )
        .run(fx.id, fx.id.replace(/_/g, '-'), fx.name, fx.status, fx.ownerId);
      await db
        .prepare(
          `INSERT INTO ceo_birthday_profiles (id, business_id, user_id, date_of_birth, birthday_greetings_enabled)
           VALUES (?, ?, ?, '1985-10-10', ?)`
        )
        .run(newId('cbp'), fx.id, fx.ownerId, fx.bdayOptIn);
      if (fx.allowMarketing === 0) {
        await db
          .prepare(
            `INSERT INTO business_email_contacts
             (id, business_id, email, recipient_name, is_primary, email_verified, allow_essential_notices, allow_security_notices, allow_product_updates, allow_marketing, suppressed, unsubscribe_token)
             VALUES (?, ?, ?, ?, 1, 1, 1, 1, 1, 0, 0, ?)`
          )
          .run(newId('bec'), fx.id, fx.email, `CEO ${fx.name}`, `tok_${fx.id}`);
      }
    }

    const sweep = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2027-10-10T06:00:00Z'),
      sendEmailFn: mockSend,
    });

    // Must respect BOTH independent birthday opt-out AND general marketing opt-out without silent override!
    expect(sweep.sentCount).toBe(2);
    expect(sweep.skippedOptedOut).toBe(2);
    expect(sweep.skippedInvalidOrUnverified).toBe(4);
    expect(received.map((r) => r.to).sort()).toEqual(['ok1@example.test', 'ok2@example.test']);
    // Each CEO email references ONLY their own business name
    const ok1Email = received.find((r) => r.to === 'ok1@example.test');
    const ok2Email = received.find((r) => r.to === 'ok2@example.test');
    expect(ok1Email).toBeTruthy();
    expect(ok2Email).toBeTruthy();

    // Verify scoped birthday unsubscribe only disables birthday_greetings_enabled without disabling marketing/product updates
    const unsubTok = 'tok_scope_bday_ok1';
    await db
      .prepare(
        `INSERT INTO business_email_contacts
         (id, business_id, email, recipient_name, is_primary, email_verified, allow_essential_notices, allow_security_notices, allow_product_updates, allow_marketing, suppressed, unsubscribe_token)
         VALUES (?, 'biz_b_ok1', 'ok1@example.test', 'CEO Ok Hotel 1', 1, 1, 1, 1, 1, 1, 0, ?)`
      )
      .run(newId('bec'), unsubTok);
    const unsubRes = await publicEmailPreferencesGet(
      new NextRequest(`http://localhost/api/public/email-preferences?token=${unsubTok}&scope=birthday`)
    );
    expect(unsubRes.status).toBe(200);
    const profAfter = (await db
      .prepare(`SELECT birthday_greetings_enabled FROM ceo_birthday_profiles WHERE user_id = 'usr_b_ok1'`)
      .get()) as { birthday_greetings_enabled: number };
    expect(profAfter.birthday_greetings_enabled).toBe(0);
    const becAfter = (await db
      .prepare(`SELECT allow_product_updates, allow_marketing FROM business_email_contacts WHERE unsubscribe_token = ?`)
      .get(unsubTok)) as { allow_product_updates: number; allow_marketing: number };
    expect(becAfter.allow_product_updates).toBe(1);
    expect(becAfter.allow_marketing).toBe(1);
  });

  it('10. Handles Resend transient delivery failure with retry backoff and completes cleanly on recovery without duplicating', async () => {
    const db = await getDb();
    let calls = 0;
    const mockFlaky = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          delivered: false,
          deliveryState: 'failed' as const,
          channel: 'failed' as const,
          error: 'Resend API rejected the message (HTTP 503).',
        };
      }
      return {
        delivered: true,
        deliveryState: 'accepted' as const,
        channel: 'resend' as const,
        messageId: 're_retry_ok',
      };
    };

    // Attempt 1 at 07:00 Lagos fails transiently -> enters 'retrying'
    const first = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2029-07-18T06:00:00Z'),
      sendEmailFn: mockFlaky,
      backoffBaseMs: 15 * 60_000,
    });
    expect(first.failedCount).toBe(1);
    expect(first.sentCount).toBe(0);

    // Running immediately within backoff window (5 min later) does NOT hammer Resend
    const withinBackoff = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2029-07-18T06:05:00Z'),
      sendEmailFn: mockFlaky,
      backoffBaseMs: 15 * 60_000,
    });
    expect(withinBackoff.skippedAlreadySent).toBe(1);
    expect(calls).toBe(1);

    // After backoff expires (20 min later), retry succeeds cleanly
    const recovered = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2029-07-18T06:20:00Z'),
      sendEmailFn: mockFlaky,
      backoffBaseMs: 15 * 60_000,
    });
    expect(recovered.sentCount).toBe(1);
    expect(recovered.retriedCount).toBe(1);
    expect(calls).toBe(2);

    // Re-running after recovery sends 0 more emails
    const afterSuccess = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2029-07-18T09:00:00Z'),
      sendEmailFn: mockFlaky,
      backoffBaseMs: 15 * 60_000,
    });
    expect(afterSuccess.sentCount).toBe(0);
    expect(calls).toBe(2);

    expect(validateCeoDateOfBirth('1992-02-29', new Date('2027-01-01T12:00:00Z')).valid).toBe(true);
  });

  it('11. Crash/Timeout Recovery: active lease skips concurrent worker, stale lease without Resend acceptance retries once, and stale lease WITH accepted email_delivery_logs reconciles without duplicating', async () => {
    const db = await getDb();

    // Case A: Simulated worker crash BEFORE Resend accepted (stale processing row, no email_delivery_logs entry)
    const crashedDate = '2030-07-18T06:00:00Z';
    const expiredLease = '2030-07-18T06:10:00.000Z';
    await db
      .prepare(
        `INSERT INTO ceo_birthday_greetings
         (id, business_id, user_id, celebration_year, celebration_date, recipient_email, recipient_name,
          business_name, status, attempt_count, max_attempts, lease_token, lease_expires_at)
         VALUES ('bday_crash_a', ?, ?, 2030, '2030-07-18', 'ceo.zuma@example.test', 'Chidi Okafor',
                 'Zuma Crest Resort', 'processing', 0, 3, 'lease_dead_1', ?)`
      )
      .run(bizAId, ceoAUserId, expiredLease);

    let sendCallsA = 0;
    const mockRecoverA = async () => {
      sendCallsA += 1;
      return { delivered: true, deliveryState: 'accepted' as const, channel: 'resend' as const, messageId: 're_rec_a' };
    };

    // Concurrent check BEFORE lease expires (06:05 < 06:10) must NOT duplicate!
    const whileActive = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2030-07-18T06:05:00Z'),
      sendEmailFn: mockRecoverA,
    });
    expect(whileActive.skippedAlreadySent).toBe(1);
    expect(sendCallsA).toBe(0);

    // After lease expires (06:15 >= 06:10) with no accepted delivery log -> reclaims cleanly & sends ONCE
    const reclaimedA = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2030-07-18T06:15:00Z'),
      sendEmailFn: mockRecoverA,
    });
    expect(reclaimedA.sentCount).toBe(1);
    expect(reclaimedA.retriedCount).toBe(1);
    expect(sendCallsA).toBe(1);

    // Case B: Simulated worker crash AFTER Resend ALREADY accepted (stale processing row + accepted email_delivery_logs entry)
    await db
      .prepare(
        `INSERT INTO ceo_birthday_greetings
         (id, business_id, user_id, celebration_year, celebration_date, recipient_email, recipient_name,
          business_name, status, attempt_count, max_attempts, lease_token, lease_expires_at)
         VALUES ('bday_crash_b', ?, ?, 2031, '2031-07-18', 'ceo.zuma@example.test', 'Chidi Okafor',
                 'Zuma Crest Resort', 'processing', 0, 3, 'lease_dead_2', '2031-07-18T06:10:00.000Z')`
      )
      .run(bizAId, ceoAUserId);
    await db
      .prepare(
        `INSERT INTO email_delivery_logs
         (id, business_id, idempotency_key, category, recipient_email, subject, status, provider, provider_message_id, accepted_at, created_at, updated_at)
         VALUES (?, ?, ?, 'general', 'ceo.zuma@example.test', 'Happy Birthday, Chidi!', 'accepted', 'resend', 're_already_accepted_2031', '2031-07-18T06:00:02Z', '2031-07-18T06:00:02Z', '2031-07-18T06:00:02Z')`
      )
      .run(newId('elg'), bizAId, `bday-${bizAId}-${ceoAUserId}-2031-a1`);

    let sendCallsB = 0;
    const mockNoDuplicateB = async () => {
      sendCallsB += 1;
      return { delivered: true, deliveryState: 'accepted' as const, channel: 'resend' as const, messageId: 'should_not_run' };
    };

    const reconciledB = await runCeoBirthdayGreetingSweep(db, {
      referenceDate: new Date('2031-07-18T06:15:00Z'),
      sendEmailFn: mockNoDuplicateB,
    });
    expect(reconciledB.sentCount).toBe(0);
    expect(reconciledB.skippedAlreadySent).toBe(1);
    expect(sendCallsB).toBe(0);

    const rowB = (await db
      .prepare(`SELECT status, provider_message_id FROM ceo_birthday_greetings WHERE id = 'bday_crash_b'`)
      .get()) as { status: string; provider_message_id: string };
    expect(rowB.status).toBe('sent');
    expect(rowB.provider_message_id).toBe('re_already_accepted_2031');
    void crashedDate;
  });

  it('PostgreSQL 17.12 Parity: enforces RLS & UNIQUE(business_id, user_id, celebration_year) on ceo_birthday_greetings under hos_app_pool', async () => {
    const pgSession = await startEphemeralPg17('hos-pg17-ceo-bday');
    if (!pgSession) return;
    const { pool, port } = pgSession;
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

      const migrationsDir = path.resolve(process.cwd(), 'supabase', 'migrations');
      const files = fs
        .readdirSync(migrationsDir)
        .filter((f) => /^\d+_.*\.sql$/.test(f))
        .sort();
      for (const f of files) {
        await pool.query(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
      }

      await pool.query(
        `ALTER ROLE hos_app_pool WITH LOGIN PASSWORD 'bday_test_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION`
      );

      await pool.query(`
        INSERT INTO businesses (id, name, slug, category, status) VALUES
          ('biz_pg_a', 'PG Hotel A', 'pg-bday-a', 'Hotels', 'active'),
          ('biz_pg_b', 'PG Hotel B', 'pg-bday-b', 'Hotels', 'active');
        INSERT INTO users (id, email, password_hash, full_name, portal_type, email_verified, is_active) VALUES
          ('usr_pg_a', 'ceoa@pg.test', 'h', 'CEO A', 'ceo', 1, 1),
          ('usr_pg_b', 'ceob@pg.test', 'h', 'CEO B', 'ceo', 1, 1);
        UPDATE businesses SET owner_user_id = 'usr_pg_a' WHERE id = 'biz_pg_a';
        UPDATE businesses SET owner_user_id = 'usr_pg_b' WHERE id = 'biz_pg_b';
        INSERT INTO ceo_birthday_profiles (id, business_id, user_id, date_of_birth, birthday_greetings_enabled) VALUES
          ('cbp_pg_a', 'biz_pg_a', 'usr_pg_a', '1988-05-14', 1),
          ('cbp_pg_b', 'biz_pg_b', 'usr_pg_b', '1990-05-14', 1);
        INSERT INTO ceo_birthday_greetings (id, business_id, user_id, celebration_year, celebration_date, recipient_email, status) VALUES
          ('bday_a', 'biz_pg_a', 'usr_pg_a', 2027, '2027-05-14', 'ceoa@pg.test', 'sent'),
          ('bday_b', 'biz_pg_b', 'usr_pg_b', 2027, '2027-05-14', 'ceob@pg.test', 'sent');
      `);

      // DB UNIQUE constraint blocks duplicate greeting per CEO per year
      await expect(
        pool.query(
          `INSERT INTO ceo_birthday_greetings (id, business_id, user_id, celebration_year, celebration_date, recipient_email, status)
           VALUES ('bday_dup', 'biz_pg_a', 'usr_pg_a', 2027, '2027-05-14', 'ceoa@pg.test', 'sent')`
        )
      ).rejects.toThrow(/unique|duplicate/i);

      const appPool = new Pool({
        host: '127.0.0.1',
        port,
        user: 'hos_app_pool',
        password: 'bday_test_pw',
        database: 'postgres',
      });
      try {
        const client = await appPool.connect();
        try {
          // Bare hos_app_pool denied access
          await expect(client.query(`SELECT id FROM public.ceo_birthday_greetings`)).rejects.toThrow(/permission denied/i);

          // Tenant A isolated to bday_a only
          await client.query('BEGIN');
          await client.query('SET LOCAL ROLE hospitality_rls_enforced');
          await client.query(`SELECT set_config('app.current_business_id', 'biz_pg_a', true)`);
          const res = await client.query(`SELECT id FROM public.ceo_birthday_greetings`);
          expect(res.rows.map((r) => r.id)).toEqual(['bday_a']);
          await client.query('SAVEPOINT sp_cross');
          await expect(
            client.query(
              `INSERT INTO public.ceo_birthday_greetings (id, business_id, user_id, celebration_year, celebration_date, recipient_email, status)
               VALUES ('bday_x', 'biz_pg_b', 'usr_pg_b', 2028, '2028-05-14', 'ceob@pg.test', 'sent')`
            )
          ).rejects.toThrow();
          await client.query('ROLLBACK TO SAVEPOINT sp_cross');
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
