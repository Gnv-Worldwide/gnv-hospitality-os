import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `hos-app-pool-diag-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import {
  closeDbForTest,
  getPgRuntimeRoleDiagnostic,
  inspectPgRuntimeRole,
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

  it('reports non-secret sqlite metadata cleanly in SQLite test environments', async () => {
    const diag = await getPgRuntimeRoleDiagnostic();
    expect(diag.dialect).toBe('sqlite');
    expect(diag.expectedRole).toBe('hos_app_pool');
    expect(diag.restrictedRuntimeCompliant).toBe(true);
    expect(JSON.stringify(diag)).not.toContain('postgres://');
  });
});
