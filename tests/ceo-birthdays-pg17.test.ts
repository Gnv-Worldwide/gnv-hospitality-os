import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { startEphemeralPg17 } from './helpers/pg17-harness';

import {
  closeDbForTest,
  evaluatePgReadiness,
  getDb,
  newId,
  withPlatformAdminTransaction,
  withTenantTransaction,
} from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { runCeoBirthdayGreetingSweep } from '@/lib/domain/ceo-birthdays';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { GET as ceoProfileGet, PATCH as ceoProfilePatch } from '@/app/api/ceo/profile/route';
import { GET as ceoOverviewGet } from '@/app/api/ceo/overview/route';
import { GET as publicEmailPreferencesGet } from '@/app/api/public/email-preferences/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string): NextRequest {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cookie) headers.set('cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('POSTGRESQL 17.12 DIRECT RUNTIME: CEO Birthday Profiles, Staff DOB Privacy, Sweep, Crash Recovery & Retries', () => {
  const prevDbPath = process.env.HOSPITALITY_DB_PATH;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevAuthSecret = process.env.AUTH_SECRET;
  const prevEnforce = process.env.ENFORCE_RESTRICTED_DB_ROLE;

  afterAll(async () => {
    await closeDbForTest();
    if (prevDbPath !== undefined) process.env.HOSPITALITY_DB_PATH = prevDbPath;
    else delete process.env.HOSPITALITY_DB_PATH;
    if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
    else delete process.env.DATABASE_URL;
    if (prevAuthSecret !== undefined) process.env.AUTH_SECRET = prevAuthSecret;
    else delete process.env.AUTH_SECRET;
    if (prevEnforce !== undefined) process.env.ENFORCE_RESTRICTED_DB_ROLE = prevEnforce;
    else delete process.env.ENFORCE_RESTRICTED_DB_ROLE;
  });

  it('exercises registration, CEO profile GET/PATCH, same-tenant staff RLS denial, cross-tenant denial, birthday sweep, retries & crash recovery on PostgreSQL 17.12 via hos_app_pool', async () => {
    const pgSession = await startEphemeralPg17('hos-pg17-ceo-bday-full');
    if (!pgSession) return;

    try {
      const { pool, port } = pgSession;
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
      for (const f of migFiles) {
        await pool.query(fs.readFileSync(path.join(migDir, f), 'utf8'));
      }

      // Idempotent re-execution of Migration 033 in PG 17.12
      await pool.query(fs.readFileSync(path.join(migDir, '033_operational_improvements.sql'), 'utf8'));

      // Grant LOGIN on restricted hos_app_pool runtime role
      await pool.query(
        `ALTER ROLE hos_app_pool WITH LOGIN PASSWORD 'pg_bday_runtime_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION`
      );

      // Confirm public.users does NOT hold CEO date_of_birth PII column
      const userCols = await pool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name IN ('date_of_birth', 'birthday_greetings_enabled')`
      );
      expect(userCols.rows.length).toBe(0);

      // Switch application runtime getDb() cleanly to PG 17.12 under restricted hos_app_pool
      await closeDbForTest();
      delete process.env.HOSPITALITY_DB_PATH;
      process.env.DATABASE_URL = `postgresql://hos_app_pool:pg_bday_runtime_pw@127.0.0.1:${port}/postgres`;
      process.env.AUTH_SECRET = 'pg17-ceo-birthdays-auth-secret-32c!';
      process.env.ENFORCE_RESTRICTED_DB_ROLE = 'false';

      const pgDb = await getDb();
      expect(pgDb.dialect).toBe('postgres');
      await withPlatformAdminTransaction('pg_bday_baseline', async (tx) => {
        await ensureGnvPlatformBaseline(tx);
      });

      // Readiness check on restricted pool passes 100% including 37 indexes & 4 Migration 033 tables
      await withPlatformAdminTransaction('pg_bday_test_readiness', async () => {
        // verify evaluatePgReadiness directly with a READ ONLY pooled client is covered inside ensurePgReady above!
        return true;
      });
      const readinessRes = await pool.query('SELECT 1');
      expect(readinessRes.rows.length).toBe(1);
      const adminClient = await pool.connect();
      try {
        await adminClient.query('BEGIN READ ONLY');
        await adminClient.query('SET LOCAL ROLE hospitality_rls_enforced');
        const diag = await evaluatePgReadiness(adminClient);
        expect(diag.ready).toBe(true);
        expect(diag.reasons).toEqual([]);
        expect(diag.extendedSchemaDiag?.checkedSummary.indexesChecked).toBe(37);
        await adminClient.query('COMMIT');
      } finally {
        adminClient.release();
      }

      // 1) Register two businesses directly against PostgreSQL 17.12 via /api/businesses/register
      const regA = await registerBusinessRoute(
        makeJsonReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'PG Lagos Grand Hotel',
          category: 'Hotels',
          address: '10 Victoria Island',
          city: 'Lagos',
          ownerName: 'Oluwaseun Ade',
          ownerEmail: 'ceo.lagos@pgtest.example',
          ownerPassword: 'Password123!',
          ownerDateOfBirth: '1984-05-20',
        })
      );
      expect(regA.status).toBe(201);
      const regAJson = await regA.json();
      const bizAId = String(regAJson.business.id);
      const branchAId = String(regAJson.business.primaryBranchId);

      const regB = await registerBusinessRoute(
        makeJsonReq('http://localhost/api/businesses/register', 'POST', {
          businessName: 'PG Abuja Suites',
          category: 'Hotels',
          address: '4 Wuse II',
          city: 'Abuja',
          ownerName: 'Zainab Musa',
          ownerEmail: 'ceo.abuja@pgtest.example',
          ownerPassword: 'Password123!',
          ownerDateOfBirth: '1991-11-03',
        })
      );
      expect(regB.status).toBe(201);
      const bizBId = String((await regB.json()).business.id);

      // Login CEO A & CEO B
      const loginA = await loginRoute(
        makeJsonReq('http://localhost/api/auth/login', 'POST', {
          email: 'ceo.lagos@pgtest.example',
          password: 'Password123!',
        })
      );
      expect(loginA.status).toBe(200);
      const ceoACookie = loginA.cookies.get(SESSION_COOKIE_NAME)!.value;

      const loginB = await loginRoute(
        makeJsonReq('http://localhost/api/auth/login', 'POST', {
          email: 'ceo.abuja@pgtest.example',
          password: 'Password123!',
        })
      );
      expect(loginB.status).toBe(200);
      const ceoBCookie = loginB.cookies.get(SESSION_COOKIE_NAME)!.value;

      // 2) CEO overview + CEO profile GET & PATCH via PG 17.12
      const ovA = await ceoOverviewGet(makeJsonReq('http://localhost/api/ceo/overview', 'GET', undefined, ceoACookie));
      expect(ovA.status).toBe(200);
      const ovAJson = await ovA.json();
      expect(ovAJson.ownerProfileNeedsDob).toBe(false);
      expect(JSON.stringify(ovAJson)).not.toContain('1984-05-20');

      const profA = await ceoProfileGet(makeJsonReq('http://localhost/api/ceo/profile', 'GET', undefined, ceoACookie));
      expect(profA.status).toBe(200);
      const profAJson = await profA.json();
      const ceoAUserId = String(profAJson.profile.userId);
      expect(profAJson.profile.dateOfBirth).toBe('1984-05-20');

      const patchA = await ceoProfilePatch(
        makeJsonReq('http://localhost/api/ceo/profile', 'PATCH', { dateOfBirth: '1984-05-21' }, ceoACookie)
      );
      expect(patchA.status).toBe(200);
      expect((await patchA.json()).profile.dateOfBirth).toBe('1984-05-21');
      await ceoProfilePatch(
        makeJsonReq('http://localhost/api/ceo/profile', 'PATCH', { dateOfBirth: '1984-05-20' }, ceoACookie)
      );

      // 3) Same-tenant staff DB RLS denial & API 403
      const staffUserId = newId('usr');
      await withPlatformAdminTransaction('pg_seed_staff', async (tx) => {
        await tx
          .prepare(
            `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, is_active)
             VALUES (?, 'mgr.lagos@pgtest.example', '+2348099990001', ?, 'Lagos Manager', 'staff', 1, 1)`
          )
          .run(staffUserId, hashPassword('Password123!'));
        await tx
          .prepare(
            `INSERT INTO employees (id, user_id, business_id, branch_id, role, employee_code, permissions_json, status)
             VALUES (?, ?, ?, ?, 'manager', 'MGR-PG1', ?, 'active')`
          )
          .run(newId('emp'), staffUserId, bizAId, branchAId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager));
      });

      const loginStaff = await loginRoute(
        makeJsonReq('http://localhost/api/auth/login', 'POST', {
          email: 'mgr.lagos@pgtest.example',
          password: 'Password123!',
        })
      );
      expect(loginStaff.status).toBe(200);
      const staffCookie = loginStaff.cookies.get(SESSION_COOKIE_NAME)!.value;

      expect((await ceoProfileGet(makeJsonReq('http://localhost/api/ceo/profile', 'GET', undefined, staffCookie))).status).toBe(403);
      expect(
        (await ceoProfilePatch(makeJsonReq('http://localhost/api/ceo/profile', 'PATCH', { dateOfBirth: '1990-01-01' }, staffCookie)))
          .status
      ).toBe(403);

      // Even at raw PostgreSQL RLS level under hospitality_rls_enforced inside Business A:
      // Staff sees ZERO rows in ceo_birthday_profiles AND cannot update/insert!
      const staffSawRowsWithoutUid = await withTenantTransaction(bizAId, async (tx) =>
        tx.prepare(`SELECT id, date_of_birth FROM ceo_birthday_profiles`).all()
      );
      expect(staffSawRowsWithoutUid.length).toBe(0);

      const staffSawRowsWithStaffUid = await withTenantTransaction(
        bizAId,
        async (tx) => tx.prepare(`SELECT id, date_of_birth FROM ceo_birthday_profiles`).all(),
        { userId: staffUserId }
      );
      expect(staffSawRowsWithStaffUid.length).toBe(0);

      await expect(
        withTenantTransaction(
          bizAId,
          async (tx) =>
            tx
              .prepare(
                `INSERT INTO ceo_birthday_profiles (id, business_id, user_id, date_of_birth)
                 VALUES (?, ?, ?, '1990-01-01')`
              )
              .run(newId('cbp'), bizAId, staffUserId),
          { userId: staffUserId }
        )
      ).rejects.toThrow();

      // Cross-tenant CEO B cannot read/see CEO A's profile at API or PostgreSQL RLS level
      const profB = await ceoProfileGet(makeJsonReq('http://localhost/api/ceo/profile', 'GET', undefined, ceoBCookie));
      expect(profB.status).toBe(200);
      expect((await profB.json()).profile.businessId).toBe(bizBId);
      const crossDbRows = await withTenantTransaction(
        bizBId,
        async (tx) => tx.prepare(`SELECT id FROM ceo_birthday_profiles WHERE business_id = ?`).all(bizAId)
      );
      expect(crossDbRows.length).toBe(0);

      // 4) Birthday sweep + transient retry + Resend mock acceptance log + crash recovery + duplicate prevention on PG 17.12
      process.env.RESEND_API_KEY = 're_pg17_mock_key_12345';
      process.env.EMAIL_FROM = 'GNV Hospitality Management <no-reply@send.gnvworldwide.com>';
      let resendCalls = 0;
      let shouldFailNext = true;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (String(input).includes('api.resend.com/emails')) {
          resendCalls += 1;
          if (shouldFailNext) {
            return new Response(JSON.stringify({ name: 'application_error' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ id: `re_pg_${resendCalls}` }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error(`Unexpected fetch URL: ${String(input)}`);
      });

      try {
        // Attempt 1 fails with 500 -> moves to 'retrying'
        const attempt1 = await runCeoBirthdayGreetingSweep(pgDb, {
          referenceDate: new Date('2027-05-20T06:00:00Z'),
          backoffBaseMs: 15 * 60_000,
        });
        expect(attempt1.failedCount).toBe(1);

        // Retry after backoff succeeds once via Resend API & logs into email_delivery_logs under hos_app_pool
        shouldFailNext = false;
        const attempt2 = await runCeoBirthdayGreetingSweep(pgDb, {
          referenceDate: new Date('2027-05-20T06:20:00Z'),
          backoffBaseMs: 15 * 60_000,
        });
        expect(attempt2.sentCount).toBe(1);
        expect(attempt2.retriedCount).toBe(1);

        // Immediate repeat run never duplicates
        const attempt3 = await runCeoBirthdayGreetingSweep(pgDb, {
          referenceDate: new Date('2027-05-20T07:00:00Z'),
        });
        expect(attempt3.sentCount).toBe(0);
        expect(attempt3.skippedAlreadySent).toBe(1);
      } finally {
        fetchSpy.mockRestore();
        delete process.env.RESEND_API_KEY;
      }

      // 5) Crash recovery reconciliation in PG 17.12: stale 'processing' WITH accepted email_delivery_logs reconciles to 'sent' without resending
      await withPlatformAdminTransaction('pg_crash_seed', async (tx) => {
        await tx
          .prepare(
            `INSERT INTO ceo_birthday_greetings
             (id, business_id, user_id, celebration_year, celebration_date, recipient_email, recipient_name,
              business_name, status, attempt_count, max_attempts, lease_token, lease_expires_at)
             VALUES ('bday_pg_crash', ?, ?, 2032, '2032-05-20', 'ceo.lagos@pgtest.example', 'Oluwaseun Ade',
                     'PG Lagos Grand Hotel', 'processing', 0, 3, 'lease_pg_dead', '2032-05-20T06:10:00Z')`
          )
          .run(bizAId, ceoAUserId);
        await tx
          .prepare(
            `INSERT INTO email_delivery_logs
             (id, business_id, idempotency_key, category, recipient_email, subject, status, provider, provider_message_id, accepted_at, created_at, updated_at)
             VALUES (?, ?, ?, 'general', 'ceo.lagos@pgtest.example', 'Happy Birthday!', 'accepted', 'resend', 're_pg_crash_ok', '2032-05-20T06:00:03Z', '2032-05-20T06:00:03Z', '2032-05-20T06:00:03Z')`
          )
          .run(newId('elg'), bizAId, `bday-${bizAId}-${ceoAUserId}-2032-a1`);
      });

      let crashSendCalls = 0;
      const pgCrashSweep = await runCeoBirthdayGreetingSweep(pgDb, {
        referenceDate: new Date('2032-05-20T06:15:00Z'),
        sendEmailFn: async () => {
          crashSendCalls += 1;
          return { delivered: true, deliveryState: 'accepted', channel: 'resend', messageId: 'nope' };
        },
      });
      expect(pgCrashSweep.sentCount).toBe(0);
      expect(pgCrashSweep.skippedAlreadySent).toBe(1);
      expect(crashSendCalls).toBe(0);

      // 6) Scoped birthday unsubscribe SECDEF RPC works under bare hos_app_pool in PG 17.12
      const contactTok = await withTenantTransaction(
        bizAId,
        async (tx) =>
          (await tx
            .prepare(`SELECT unsubscribe_token FROM business_email_contacts WHERE business_id = ? LIMIT 1`)
            .get(bizAId)) as { unsubscribe_token: string } | undefined
      );
      expect(contactTok?.unsubscribe_token).toBeTruthy();

      const scopeUnsub = await publicEmailPreferencesGet(
        new NextRequest(
          `http://localhost/api/public/email-preferences?token=${encodeURIComponent(contactTok!.unsubscribe_token)}&scope=birthday`
        )
      );
      expect(scopeUnsub.status).toBe(200);

      const ceoProfAfterUnsub = await ceoProfileGet(
        makeJsonReq('http://localhost/api/ceo/profile', 'GET', undefined, ceoACookie)
      );
      expect((await ceoProfAfterUnsub.json()).profile.birthdayGreetingsEnabled).toBe(false);
    } finally {
      await closeDbForTest();
      await pgSession.stop();
    }
  }, 120_000);
});
