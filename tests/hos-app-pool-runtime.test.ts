import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `hos-app-pool-diag-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import {
  closeDbForTest,
  getPgRuntimeRoleDiagnostic,
  inspectPgRuntimeRole,
  isRestrictedPgRoleEnforced,
  validateRestrictedRuntimeDatabaseUrl,
  type PgQueryable,
} from '@/lib/db/client';

describe('Restricted NOBYPASSRLS Runtime Database Role Diagnostics', () => {
  afterAll(async () => {
    await closeDbForTest();
  });

  it('approves compliant hos_app_pool configuration without SUPERUSER, BYPASSRLS, or INHERIT', async () => {
    const mockPool: PgQueryable = {
      async query() {
        return {
          rows: [
            {
              current_user: 'hos_app_pool',
              session_user: 'hos_app_pool',
              role_name: 'hos_app_pool',
              is_superuser: false,
              has_bypass_rls: false,
              can_create_db: false,
              can_create_role: false,
              inherit_enabled: false,
              member_of_rls_role: true,
              can_set_rls_role: true,
              owns_public_tables: false,
            },
          ],
        };
      },
    };

    const diag = await inspectPgRuntimeRole(mockPool);
    expect(diag.restrictedRuntimeCompliant).toBe(true);
    expect(diag.roleName).toBe('hos_app_pool');
    expect(diag.isSuperuser).toBe(false);
    expect(diag.hasBypassRls).toBe(false);
    expect(diag.inheritEnabled).toBe(false);
    expect(diag.memberOfRlsRole).toBe(true);
    expect(diag.canSetRlsRole).toBe(true);
    expect(diag.ownsPublicTables).toBe(false);
    expect(diag.reasons).toEqual([]);
  });

  it('rejects privileged postgres role, SUPERUSER, BYPASSRLS, and INHERIT configurations', async () => {
    const privilegedPool: PgQueryable = {
      async query() {
        return {
          rows: [
            {
              current_user: 'postgres',
              session_user: 'postgres',
              role_name: 'postgres',
              is_superuser: true,
              has_bypass_rls: true,
              can_create_db: true,
              can_create_role: true,
              inherit_enabled: true,
              member_of_rls_role: true,
              can_set_rls_role: true,
              owns_public_tables: false,
            },
          ],
        };
      },
    };

    const diag = await inspectPgRuntimeRole(privilegedPool);
    expect(diag.restrictedRuntimeCompliant).toBe(false);
    expect(diag.roleName).toBe('postgres');
    expect(diag.reasons.some((r) => r.includes('postgres'))).toBe(true);
    expect(diag.reasons.some((r) => r.includes('SUPERUSER'))).toBe(true);
    expect(diag.reasons.some((r) => r.includes('BYPASSRLS'))).toBe(true);
    expect(diag.reasons.some((r) => r.includes('NOINHERIT'))).toBe(true);
  });

  it('rejects a role without SET capability or with public table ownership', async () => {
    const unsafeCases: Array<{
      can_set_rls_role: boolean;
      owns_public_tables: boolean;
      session_user?: string;
      reason: string;
    }> = [
      { can_set_rls_role: false, owns_public_tables: false, reason: 'cannot SET ROLE' },
      { can_set_rls_role: true, owns_public_tables: true, reason: 'must not own public tables' },
      {
        can_set_rls_role: true,
        owns_public_tables: false,
        session_user: 'postgres',
        reason: 'authenticate directly as hos_app_pool',
      },
    ];
    for (const unsafe of unsafeCases) {
      const mockPool: PgQueryable = {
        async query() {
          return {
            rows: [
              {
                current_user: 'hos_app_pool',
                session_user: unsafe.session_user ?? 'hos_app_pool',
                role_name: 'hos_app_pool',
                is_superuser: false,
                has_bypass_rls: false,
                can_create_db: false,
                can_create_role: false,
                inherit_enabled: false,
                member_of_rls_role: true,
                can_set_rls_role: unsafe.can_set_rls_role,
                owns_public_tables: unsafe.owns_public_tables,
              },
            ],
          };
        },
      };
      const diag = await inspectPgRuntimeRole(mockPool);
      expect(diag.restrictedRuntimeCompliant).toBe(false);
      expect(diag.reasons.some((reason) => reason.includes(unsafe.reason))).toBe(true);
    }
  });

  it('enforces the restricted role in Vercel production even when the flag is absent or false', () => {
    try {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('VERCEL', '1');
      vi.stubEnv('ENFORCE_RESTRICTED_DB_ROLE', 'false');
      expect(isRestrictedPgRoleEnforced()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not fall back to SQLite in Vercel production when the runtime URL is unavailable', async () => {
    try {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('VERCEL', '1');
      vi.stubEnv('ENFORCE_RESTRICTED_DB_ROLE', 'false');
      vi.stubEnv('HOSPITALITY_DB_PATH', TEST_DB_PATH);
      vi.stubEnv('DATABASE_URL', '');
      vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
      await expect(getPgRuntimeRoleDiagnostic()).rejects.toThrow('RESTRICTED_DB_CONNECTION_VIOLATION');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('requires the project-matched Supavisor transaction pooler URL in strict mode', () => {
    const projectRef = 'jrrkaausdithhswlwbtt';
    const supabaseUrl = `https://${projectRef}.supabase.co`;
    const poolUrl = `postgresql://hos_app_pool.${projectRef}:test-password@aws-0-eu-west-1.pooler.supabase.com:6543/postgres`;
    try {
      vi.stubEnv('ENFORCE_RESTRICTED_DB_ROLE', 'true');
      expect(() => validateRestrictedRuntimeDatabaseUrl(poolUrl, supabaseUrl)).not.toThrow();
      expect(() =>
        validateRestrictedRuntimeDatabaseUrl(
          `postgresql://postgres.${projectRef}:test-password@aws-0-eu-west-1.pooler.supabase.com:6543/postgres`,
          supabaseUrl
        )
      ).toThrow('RESTRICTED_DB_CONNECTION_VIOLATION');
      expect(() =>
        validateRestrictedRuntimeDatabaseUrl(
          `postgresql://hos_app_pool.${projectRef}:test-password@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`,
          supabaseUrl
        )
      ).toThrow('RESTRICTED_DB_CONNECTION_VIOLATION');
      expect(() =>
        validateRestrictedRuntimeDatabaseUrl(
          `postgresql://hos_app_pool.wrong-project:test-password@aws-0-eu-west-1.pooler.supabase.com:6543/postgres`,
          supabaseUrl
        )
      ).toThrow('RESTRICTED_DB_CONNECTION_VIOLATION');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports non-secret sqlite metadata cleanly in SQLite test environments', async () => {
    const diag = await getPgRuntimeRoleDiagnostic();
    expect(diag.dialect).toBe('sqlite');
    expect(diag.expectedRole).toBe('hos_app_pool');
    expect(diag.restrictedRuntimeCompliant).toBe(true);
    expect(JSON.stringify(diag)).not.toContain('postgres://');
  });
});
