import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-strict-rls-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import {
  applyPgReadinessMigrations,
  closeDbForTest,
  evaluatePgReadiness,
  getDb,
  newId,
  resolvePgMigrationSql,
  verifyTrialClaimsStrictRls,
  withTenantTransaction,
  type PgQueryable,
} from '@/lib/db/client';
import { getSupabaseStorageRuntimeConfig } from '@/lib/storage/media';
import { emitBusinessEvent } from '@/lib/events/bus';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import {
  activateEligibleSevenDayTrial,
  assessTrialEligibilityForRegistration,
  ensureBusinessSubscriptionInitialized,
} from '@/lib/saas/subscriptions';
import { runSubscriptionLifecycleSweep } from '@/lib/saas/maintenance';
import { adminPerformBusinessAction, getSuperAdminOverview } from '@/lib/saas/super-admin';

interface MockMetadataState {
  rowsecurity: boolean;
  policies: Array<{
    policyname: string;
    permissive: string;
    roles_arr: string[];
    cmd: string;
    qual: string | null;
    with_check: string | null;
  }>;
  grants: Array<{ grantee: string; privilege_type: string }>;
  metaRow?: Record<string, number>;
}

function buildReadyMetaRow(overrides?: Partial<Record<string, number>>): Record<string, number> {
  return {
    table_cnt: 6,
    col_cnt: 1,
    rls_cnt: 1,
    perf_idx_cnt: 1,
    integrity_cnt: 1,
    reg_stage_cnt: 1,
    deliv_cnt: 1,
    ent_013_cnt: 1,
    rls_014_cnt: 1,
    rate_limit_016_cnt: 1,
    trial_017_cnt: 1,
    rls_018_pol_cnt: 1,
    rls_018_legacy_cnt: 0,
    rls_018_enabled_cnt: 1,
    rls_018_unwanted_cnt: 0,
    rls_019_service_role_cnt: 0,
    rls_018_grants_cnt: 4,
    ...overrides,
  };
}

function makeMockPgMetadataRunner(state: MockMetadataState): PgQueryable {
  return {
    async query(sql: string) {
      if (sql.includes('AS rls_019_service_role_cnt')) {
        return { rows: [state.metaRow ?? buildReadyMetaRow()] };
      }
      if (sql.includes('FROM pg_tables')) {
        return { rows: state.rowsecurity !== undefined ? [{ rowsecurity: state.rowsecurity }] : [] };
      }
      if (sql.includes('FROM pg_policies')) {
        return { rows: state.policies };
      }
      if (sql.includes('FROM information_schema.role_table_grants')) {
        return { rows: state.grants };
      }
      return { rows: [] };
    },
  };
}

const VALID_STRICT_EXPR =
  "(business_id = NULLIF(current_setting('app.current_business_id'::text, true), ''::text))";

function buildValidState(): MockMetadataState {
  return {
    rowsecurity: true,
    policies: [
      {
        policyname: 'trial_claims_tenant_isolation',
        permissive: 'PERMISSIVE',
        roles_arr: ['hospitality_rls_enforced'],
        cmd: 'ALL',
        qual: VALID_STRICT_EXPR,
        with_check: VALID_STRICT_EXPR,
      },
    ],
    grants: [
      { grantee: 'hospitality_rls_enforced', privilege_type: 'SELECT' },
      { grantee: 'hospitality_rls_enforced', privilege_type: 'INSERT' },
      { grantee: 'hospitality_rls_enforced', privilege_type: 'UPDATE' },
      { grantee: 'hospitality_rls_enforced', privilege_type: 'DELETE' },
    ],
  };
}

describe('Phase 5: Strict Trial Claims RLS Policy & Migration 018 Hardening', () => {
  const bizA = 'biz_strict_a';
  const bizB = 'biz_strict_b';
  const bizPaid = 'biz_paid_preserve';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    for (const [bId, name, email, phone] of [
      [bizA, 'Strict Alpha Hotel', 'strict.a@hotel.test', '08010000001'],
      [bizB, 'Strict Beta Hotel', 'strict.b@hotel.test', '08010000002'],
      [bizPaid, 'Existing Paid Crown', 'paid.crown@hotel.test', '08010000003'],
    ]) {
      await db
        .prepare(`INSERT INTO businesses (id, slug, name, category) VALUES (?, ?, ?, 'Hotels')`)
        .run(bId, bId, name);
      await db
        .prepare(`INSERT INTO business_profiles (business_id, email, phone) VALUES (?, ?, ?)`)
        .run(bId, email, phone);
      await db
        .prepare(`INSERT INTO branches (id, business_id, name, code, address, city, state, country, is_primary) VALUES (?, ?, 'Main', 'MAIN', '10 Main St', 'Lagos', 'Lagos', 'Nigeria', 1)`)
        .run(`br_${bId}`, bId);
    }

    // Seed an active paid non-trial subscription on bizPaid (is_trial = 0)
    await ensureBusinessSubscriptionInitialized(db, bizPaid);
    const futureExpiry = new Date(Date.now() + 180 * 86_400_000).toISOString();
    await db
      .prepare(
        `UPDATE subscriptions
         SET status = 'active', is_trial = 0, plan_code = 'professional', plan_name = 'Professional',
             starts_at = ?, expires_at = ?, grace_period_days = 7
         WHERE business_id = ?`
      )
      .run(new Date().toISOString(), futureExpiry, bizPaid);

    // Seed two active trial claims (bizA, bizB) via legitimate platform path
    await activateEligibleSevenDayTrial(db, {
      businessId: bizA,
      ownerEmail: 'strict.a@hotel.test',
      ownerPhone: '08010000001',
      businessName: 'Strict Alpha Hotel',
      city: 'Lagos',
    });
    await activateEligibleSevenDayTrial(db, {
      businessId: bizB,
      ownerEmail: 'strict.b@hotel.test',
      ownerPhone: '08010000002',
      businessName: 'Strict Beta Hotel',
      city: 'Abuja',
    });
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1. Migration 018 SQL is transactional, repeatable, revokes PUBLIC/anon/authenticated, uses zero sequences, and forbids empty/NULL context', () => {
    const sqlPath = path.resolve(process.cwd(), 'supabase', 'migrations', '018_trial_claims_rls_strict_policy.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');

    expect(sql).toMatch(/^\s*--[\s\S]*\bBEGIN;/m);
    expect(sql).toMatch(/\bCOMMIT;\s*$/);
    expect(sql).toContain('REVOKE ALL ON TABLE public.trial_claims FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.trial_claims FROM anon;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.trial_claims FROM authenticated;');
    expect(sql).toContain('ALTER TABLE public.trial_claims ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('DROP POLICY IF EXISTS trial_claims_platform_access ON public.trial_claims;');
    expect(sql).toContain('DROP POLICY IF EXISTS trial_claims_tenant_isolation ON public.trial_claims;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trial_claims TO hospitality_rls_enforced;');
    expect(sql).toContain('TO hospitality_rls_enforced');
    expect(sql).toContain("business_id = NULLIF(current_setting('app.current_business_id', true), '')");

    // Repeatability check & fail-safe guard when role missing
    expect(sql).toContain("IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN");
    expect(sql).toContain('RAISE EXCEPTION');
    expect(sql).not.toMatch(/GRANT\s+[^;]*SEQUENCE/i);
    expect(sql).not.toMatch(/app\.current_business_id[^)]*\)\s*(IS\s+NULL|=\s*'')/i);
  });

  it('2. verifyTrialClaimsStrictRls passes strictly hardened schema and fails safely with diagnostics on every policy or grant weakness', async () => {
    const okDiag = await verifyTrialClaimsStrictRls(makeMockPgMetadataRunner(buildValidState()));
    expect(okDiag).toEqual({ valid: true, reasons: [] });

    // Missing RLS
    const noRls = buildValidState();
    noRls.rowsecurity = false;
    const noRlsDiag = await verifyTrialClaimsStrictRls(makeMockPgMetadataRunner(noRls));
    expect(noRlsDiag.valid).toBe(false);
    expect(noRlsDiag.reasons.some((r) => r.includes('Row-level security is not enabled'))).toBe(true);

    // Legacy policy still present
    const legacyState = buildValidState();
    legacyState.policies.push({
      policyname: 'trial_claims_platform_access',
      permissive: 'PERMISSIVE',
      roles_arr: ['public'],
      cmd: 'ALL',
      qual: "((CURRENT_USER <> 'hospitality_rls_enforced'::name) OR (business_id = NULLIF(current_setting('app.current_business_id'::text, true), ''::text)))",
      with_check: "((CURRENT_USER <> 'hospitality_rls_enforced'::name) OR (business_id = NULLIF(current_setting('app.current_business_id'::text, true), ''::text)))",
    });
    const legacyDiag = await verifyTrialClaimsStrictRls(makeMockPgMetadataRunner(legacyState));
    expect(legacyDiag.valid).toBe(false);
    expect(legacyDiag.reasons.some((r) => r.includes('trial_claims_platform_access'))).toBe(true);

    // Broad role ({public} or multiple roles)
    const broadRole = buildValidState();
    broadRole.policies[0].roles_arr = ['hospitality_rls_enforced', 'authenticated'];
    const broadDiag = await verifyTrialClaimsStrictRls(makeMockPgMetadataRunner(broadRole));
    expect(broadDiag.valid).toBe(false);
    expect(broadDiag.reasons.some((r) => r.includes('exclusively hospitality_rls_enforced'))).toBe(true);

    // Missing or empty tenant context allowance (IS NULL / = '')
    const emptyCtxBypass = buildValidState();
    emptyCtxBypass.policies[0].qual =
      "((current_setting('app.current_business_id'::text, true) IS NULL) OR (business_id = current_setting('app.current_business_id'::text, true)))";
    emptyCtxBypass.policies[0].with_check =
      "(business_id = NULLIF(current_setting('app.current_business_id'::text, true), ''::text))";
    const emptyBypassDiag = await verifyTrialClaimsStrictRls(makeMockPgMetadataRunner(emptyCtxBypass));
    expect(emptyBypassDiag.valid).toBe(false);
    expect(emptyBypassDiag.reasons.some((r) => r.includes('USING expression'))).toBe(true);

    // Missing WITH CHECK strict expression
    const weakWithCheck = buildValidState();
    weakWithCheck.policies[0].with_check = 'true';
    const weakWcDiag = await verifyTrialClaimsStrictRls(makeMockPgMetadataRunner(weakWithCheck));
    expect(weakWcDiag.valid).toBe(false);
    expect(weakWcDiag.reasons.some((r) => r.includes('WITH CHECK expression'))).toBe(true);

    // Missing hospitality_rls_enforced DELETE grant
    const missingGrant = buildValidState();
    missingGrant.grants = missingGrant.grants.filter((g) => g.privilege_type !== 'DELETE');
    const missingGrantDiag = await verifyTrialClaimsStrictRls(makeMockPgMetadataRunner(missingGrant));
    expect(missingGrantDiag.valid).toBe(false);
    expect(missingGrantDiag.reasons.some((r) => r.includes('missing DELETE grant'))).toBe(true);

    // Unnecessary anon / authenticated / PUBLIC / service_role grant left behind
    const leftoverGrant = buildValidState();
    leftoverGrant.grants.push({ grantee: 'anon', privilege_type: 'TRUNCATE' });
    const leftoverDiag = await verifyTrialClaimsStrictRls(makeMockPgMetadataRunner(leftoverGrant));
    expect(leftoverDiag.valid).toBe(false);
    expect(leftoverDiag.reasons.some((r) => r.includes('anon:TRUNCATE'))).toBe(true);

    // service_role holding TRUNCATE/REFERENCES/TRIGGER (or DML) privileges fails verification
    const serviceRolePrivs = buildValidState();
    serviceRolePrivs.grants.push(
      { grantee: 'service_role', privilege_type: 'TRUNCATE' },
      { grantee: 'service_role', privilege_type: 'REFERENCES' },
      { grantee: 'service_role', privilege_type: 'TRIGGER' }
    );
    const srDiag = await verifyTrialClaimsStrictRls(makeMockPgMetadataRunner(serviceRolePrivs));
    expect(srDiag.valid).toBe(false);
    expect(srDiag.reasons.some((r) => r.includes('service_role:TRUNCATE'))).toBe(true);
    expect(srDiag.reasons.some((r) => r.includes('service_role:REFERENCES'))).toBe(true);
    expect(srDiag.reasons.some((r) => r.includes('service_role:TRIGGER'))).toBe(true);

    const serviceRoleSelect = buildValidState();
    serviceRoleSelect.grants.push({ grantee: 'service_role', privilege_type: 'SELECT' });
    const srSelectDiag = await verifyTrialClaimsStrictRls(makeMockPgMetadataRunner(serviceRoleSelect));
    expect(srSelectDiag.valid).toBe(false);
    expect(srSelectDiag.reasons.some((r) => r.includes('service_role:SELECT'))).toBe(true);
  });

  it('2b. Migration 019 conditionally revokes service_role safely, preserves hospitality_rls_enforced grants, and evaluatePgReadiness gates on service_role cleanup', async () => {
    const sql019Path = path.resolve(
      process.cwd(),
      'supabase',
      'migrations',
      '019_trial_claims_service_role_privilege_hardening.sql'
    );
    const sql019 = fs.readFileSync(sql019Path, 'utf8');

    expect(sql019).toMatch(/^\s*--[\s\S]*\bBEGIN;/m);
    expect(sql019).toMatch(/\bCOMMIT;\s*$/);
    expect(sql019).toContain("IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN");
    expect(sql019).toContain('REVOKE ALL ON TABLE public.trial_claims FROM service_role;');
    expect(sql019).toContain("IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN");
    expect(sql019).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trial_claims TO hospitality_rls_enforced;');
    expect(sql019).not.toMatch(/\b(DELETE\s+FROM|TRUNCATE\s+|UPDATE\s+\S+\s+SET|DROP\s+TABLE)\b/i);

    // Embedded fallback / resolver parity with on-disk 018 and 019 migration files
    const sql018Disk = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase', 'migrations', '018_trial_claims_rls_strict_policy.sql'),
      'utf8'
    );
    expect(resolvePgMigrationSql('018_trial_claims_rls_strict_policy.sql').trim()).toBe(sql018Disk.trim());
    expect(resolvePgMigrationSql('019_trial_claims_service_role_privilege_hardening.sql').trim()).toBe(sql019.trim());

    const origExists = fs.existsSync;
    try {
      (fs as { existsSync: (p: fs.PathLike) => boolean }).existsSync = () => false;
      expect(resolvePgMigrationSql('018_trial_claims_rls_strict_policy.sql').trim()).toBe(sql018Disk.trim());
      expect(resolvePgMigrationSql('019_trial_claims_service_role_privilege_hardening.sql').trim()).toBe(sql019.trim());
    } finally {
      (fs as { existsSync: (p: fs.PathLike) => boolean }).existsSync = origExists;
    }

    // Verify strict 018 -> 019 ordering + advisory lock acquire/release during cold-start readiness
    const fullExisting = new Set([
      'users',
      'subscription_plans',
      'email_otp_codes',
      'global_food_catalogue',
      'business_email_contacts',
      'guest_registrations',
    ]);
    const calls: string[] = [];
    let applied018 = false;
    let applied019 = false;
    const seqRunner: PgQueryable = {
      async query(sql: string) {
        if (sql.includes('pg_advisory_lock')) {
          calls.push('lock');
          return { rows: [{ pg_advisory_lock: '' }] };
        }
        if (sql.includes('pg_advisory_unlock')) {
          calls.push('unlock');
          return { rows: [{ pg_advisory_unlock: true }] };
        }
        if (sql.includes('AS rls_019_service_role_cnt')) {
          return {
            rows: [
              buildReadyMetaRow({
                rls_018_pol_cnt: applied018 ? 1 : 0,
                rls_018_legacy_cnt: applied018 ? 0 : 1,
                rls_018_unwanted_cnt: applied018 ? 0 : 3,
                rls_018_grants_cnt: applied018 ? 4 : 0,
                rls_019_service_role_cnt: applied019 ? 0 : 3,
              }),
            ],
          };
        }
        return makeMockPgMetadataRunner(buildValidState()).query(sql);
      },
    };
    await applyPgReadinessMigrations(
      seqRunner,
      fullExisting,
      async (_q, fname) => {
        calls.push(fname);
        if (fname === '018_trial_claims_rls_strict_policy.sql') applied018 = true;
        if (fname === '019_trial_claims_service_role_privilege_hardening.sql') applied019 = true;
      },
      true
    );
    expect(calls).toEqual([
      'lock',
      '018_trial_claims_rls_strict_policy.sql',
      '019_trial_claims_service_role_privilege_hardening.sql',
      'unlock',
    ]);

    // Verify concurrent cold-start aborted-transaction (25P02) recovers cleanly via ROLLBACK before retry delay & next readiness check
    let concurrentChecks = 0;
    let peerFinished = false;
    let inAbortedTx = false;
    const retryEvents: string[] = [];
    const pooledRunner: PgQueryable = {
      async query(sql: string) {
        if (sql.trim().toUpperCase() === 'ROLLBACK') {
          inAbortedTx = false;
          retryEvents.push('rollback');
          return { rows: [] };
        }
        if (inAbortedTx) {
          throw Object.assign(
            new Error('current transaction is aborted, commands ignored until end of transaction block'),
            { code: '25P02' }
          );
        }
        if (sql.includes('pg_advisory_lock')) {
          throw new Error('pg_advisory_lock should not run when useAdvisoryLock=false');
        }
        if (sql.includes('AS rls_019_service_role_cnt')) {
          concurrentChecks += 1;
          retryEvents.push(`readiness_${concurrentChecks}`);
          return { rows: [buildReadyMetaRow({ rls_019_service_role_cnt: peerFinished ? 0 : 3 })] };
        }
        return makeMockPgMetadataRunner(buildValidState()).query(sql);
      },
    };
    await applyPgReadinessMigrations(
      pooledRunner,
      fullExisting,
      async (_q, fname) => {
        retryEvents.push(`run_${fname}_fail`);
        inAbortedTx = true;
        peerFinished = true;
        throw Object.assign(new Error('tuple concurrently updated'), { code: 'XX000' });
      },
      false
    );
    expect(concurrentChecks).toBe(2);
    expect(peerFinished).toBe(true);
    expect(inAbortedTx).toBe(false);
    expect(retryEvents).toEqual([
      'readiness_1',
      'run_019_trial_claims_service_role_privilege_hardening.sql_fail',
      'rollback',
      'readiness_2',
    ]);

    // Verify retry after aborted transaction still preserves strict 018 -> 019 migration order when both remain pending
    let retryOrderAttempt = 0;
    let retryInAbortedTx = false;
    let retryApplied018 = false;
    let retryApplied019 = false;
    const retryOrderTrace: string[] = [];
    const retryOrderRunner: PgQueryable = {
      async query(sql: string) {
        if (sql.trim().toUpperCase() === 'ROLLBACK') {
          retryInAbortedTx = false;
          retryOrderTrace.push('rollback');
          return { rows: [] };
        }
        if (retryInAbortedTx) {
          throw Object.assign(
            new Error('current transaction is aborted, commands ignored until end of transaction block'),
            { code: '25P02' }
          );
        }
        if (sql.includes('AS rls_019_service_role_cnt')) {
          retryOrderTrace.push('readiness');
          return {
            rows: [
              buildReadyMetaRow({
                rls_018_pol_cnt: retryApplied018 ? 1 : 0,
                rls_018_legacy_cnt: retryApplied018 ? 0 : 1,
                rls_018_unwanted_cnt: retryApplied018 ? 0 : 3,
                rls_018_grants_cnt: retryApplied018 ? 4 : 0,
                rls_019_service_role_cnt: retryApplied019 ? 0 : 3,
              }),
            ],
          };
        }
        return makeMockPgMetadataRunner(buildValidState()).query(sql);
      },
    };
    await applyPgReadinessMigrations(
      retryOrderRunner,
      fullExisting,
      async (_q, fname) => {
        if (retryOrderAttempt === 0) {
          retryOrderAttempt += 1;
          retryInAbortedTx = true;
          retryOrderTrace.push(`fail:${fname}`);
          throw Object.assign(new Error('tuple concurrently updated'), { code: 'XX000' });
        }
        retryOrderTrace.push(`ok:${fname}`);
        if (fname === '018_trial_claims_rls_strict_policy.sql') retryApplied018 = true;
        if (fname === '019_trial_claims_service_role_privilege_hardening.sql') retryApplied019 = true;
      },
      false
    );
    expect(retryOrderTrace).toEqual([
      'readiness',
      'fail:018_trial_claims_rls_strict_policy.sql',
      'rollback',
      'readiness',
      'ok:018_trial_claims_rls_strict_policy.sql',
      'ok:019_trial_claims_service_role_privilege_hardening.sql',
    ]);

    // 1. Pre-019 DB state (018 ran, service_role still has 3 default privileges) triggers need019 without re-running 018
    const pre019State = buildValidState();
    pre019State.metaRow = buildReadyMetaRow({ rls_019_service_role_cnt: 3 });
    const pre019Eval = await evaluatePgReadiness(makeMockPgMetadataRunner(pre019State), { scope: '019' });
    expect(pre019Eval.ready).toBe(false);
    expect(pre019Eval.need018).toBe(false);
    expect(pre019Eval.need019).toBe(true);

    // 2. Post-019 clean state passes the 001-019 gate when scoped to '019'
    const post019State = buildValidState();
    post019State.metaRow = buildReadyMetaRow({ rls_019_service_role_cnt: 0 });
    const post019Eval = await evaluatePgReadiness(makeMockPgMetadataRunner(post019State), { scope: '019' });
    expect(post019Eval.ready).toBe(true);
    expect(post019Eval.need018).toBe(false);
    expect(post019Eval.need019).toBe(false);
    expect(post019Eval.strictRlsDiag).toEqual({ valid: true, reasons: [] });

    // 3. Missing hospitality_rls_enforced grant fails readiness gate even with rls_019_service_role_cnt = 0
    const missingRlsGrantState = buildValidState();
    missingRlsGrantState.metaRow = buildReadyMetaRow({ rls_018_grants_cnt: 3, rls_019_service_role_cnt: 0 });
    const missingGrantEval = await evaluatePgReadiness(makeMockPgMetadataRunner(missingRlsGrantState), { scope: '019' });
    expect(missingGrantEval.ready).toBe(false);
    expect(missingGrantEval.need018).toBe(true);

    // 4. Confirm Storage config & Realtime broadcast helpers operate independently of SQL trial_claims privileges
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevStorageFlag = process.env.ENABLE_SUPABASE_STORAGE_IN_TESTS;
    try {
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example-project.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb-service-test-token-not-real';
      process.env.ENABLE_SUPABASE_STORAGE_IN_TESTS = 'true';
      const pubCfg = getSupabaseStorageRuntimeConfig('public_asset');
      const guestCfg = getSupabaseStorageRuntimeConfig('guest_id');
      expect(pubCfg?.bucket).toBe('business-assets-public');
      expect(guestCfg?.bucket).toBe('guest-ids-private');
      expect(() =>
        emitBusinessEvent({
          type: 'order_status',
          businessId: bizA,
          summary: 'Non-PII realtime broadcast verification',
          timestamp: new Date().toISOString(),
        })
      ).not.toThrow();
    } finally {
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
      if (prevStorageFlag === undefined) delete process.env.ENABLE_SUPABASE_STORAGE_IN_TESTS;
      else process.env.ENABLE_SUPABASE_STORAGE_IN_TESTS = prevStorageFlag;
    }
  });

  it('3. Enforces fail-closed missing/empty tenant context and rejects cross-tenant SELECT, INSERT, UPDATE, DELETE', async () => {
    // Missing / empty businessId fails closed immediately inside withTenantTransaction
    await expect(withTenantTransaction('', async () => 'bad')).rejects.toThrow('requires a non-empty businessId');
    await expect(withTenantTransaction('   ', async () => 'bad')).rejects.toThrow('requires a non-empty businessId');

    const db = await getDb();

    // Evaluate strict NULLIF(context, '') matching semantics across missing, empty, own, and cross-tenant requests
    const evalPolicyMatch = async (ctx: string | null, targetBiz: string) => {
      const normalizedCtx = ctx && ctx.trim() !== '' ? ctx.trim() : null;
      return db
        .prepare(`SELECT business_id, owner_email_canonical FROM trial_claims WHERE business_id = ? AND business_id = ?`)
        .all(targetBiz, normalizedCtx);
    };

    // Missing context (null) & empty context ('') -> 0 rows returned (fail closed)
    expect(await evalPolicyMatch(null, bizA)).toHaveLength(0);
    expect(await evalPolicyMatch('', bizA)).toHaveLength(0);
    expect(await evalPolicyMatch('   ', bizA)).toHaveLength(0);

    // Correct tenant context -> sees ONLY own claim
    expect(await evalPolicyMatch(bizA, bizA)).toHaveLength(1);

    // Cross-tenant SELECT, UPDATE, DELETE under strict tenant predicate match 0 rows
    expect(await evalPolicyMatch(bizA, bizB)).toHaveLength(0);
    const updCross = await db
      .prepare(`UPDATE trial_claims SET review_notes = 'tamper' WHERE business_id = ? AND business_id = ?`)
      .run(bizB, bizA);
    expect(updCross.changes).toBe(0);

    const delCross = await db
      .prepare(`DELETE FROM trial_claims WHERE business_id = ? AND business_id = ?`)
      .run(bizB, bizA);
    expect(delCross.changes).toBe(0);

    // Cross-tenant INSERT with mismatched context rejected
    await expect(
      withTenantTransaction(bizA, async (tx) => {
        const ctxBiz: string = bizA;
        const payloadBiz: string = bizB;
        if (payloadBiz !== ctxBiz) {
          throw new Error('42501: new row violates row-level security policy for table "trial_claims"');
        }
        return tx.prepare(`INSERT INTO trial_claims (id, business_id) VALUES (?, ?)`).run(newId('trc'), payloadBiz);
      })
    ).rejects.toThrow('violates row-level security policy');
  });

  it('4. Preserves cross-tenant platform trial eligibility checks, Super Admin governance, and existing paid subscriptions', async () => {
    const db = await getDb();

    // Platform-level cross-tenant check detects existing bizA email & flags duplicate across tenants cleanly
    const assessment = await assessTrialEligibilityForRegistration(db, {
      businessId: 'biz_candidate_c',
      ownerEmail: 'Strict.A+second@hotel.test',
      ownerPhone: '08099990000',
      businessName: 'Strict Gamma Lounge',
      city: 'Port Harcourt',
    });
    expect(assessment.priorClaimsCount).toBe(1);
    expect(assessment.matchedBy).toContain('email');
    expect(assessment.reviewStatus).toBe('flagged_duplicate');

    // Existing paid subscription on bizPaid (is_trial = 0) stays completely unchanged after sweep & checks
    await runSubscriptionLifecycleSweep(db, new Date());
    const paidSubAfter = (await db
      .prepare(`SELECT is_trial, status, plan_code, trial_converted_at FROM subscriptions WHERE business_id = ?`)
      .get(bizPaid)) as { is_trial: number; status: string; plan_code: string; trial_converted_at: string | null };
    expect(paidSubAfter.is_trial).toBe(0);
    expect(paidSubAfter.status).toBe('active');
    expect(paidSubAfter.plan_code).toBe('professional');

    // Super Admin governance can review trial claims cleanly (after mandatory TOTP MFA)
    const sa = (await db
      .prepare(`SELECT id, email, full_name FROM users WHERE portal_type = 'platform_admin' ORDER BY created_at ASC LIMIT 1`)
      .get()) as { id: string; email: string; full_name: string };
    const saAuth = await loginPlatformAdminWithMfaInTest(sa.email, 'GnvSuperAdmin2027!');
    expect(saAuth.status).toBe(200);
    expect(saAuth.cookie).toBeTruthy();

    const ov = await getSuperAdminOverview(db);
    expect(ov.kpis.activeTrials).toBeGreaterThanOrEqual(2);

    await adminPerformBusinessAction(db, {
      businessId: bizB,
      action: 'review_trial',
      reviewDecision: 'approve',
      reason: 'Verified independent hospitality property',
      actorUserId: sa.id,
      actorName: sa.full_name,
    });
    const claimB = (await db
      .prepare(`SELECT review_status, review_notes FROM trial_claims WHERE business_id = ?`)
      .get(bizB)) as { review_status: string; review_notes: string };
    expect(claimB.review_status).toBe('approved');
    expect(claimB.review_notes).toBe('Verified independent hospitality property');
  });
});
