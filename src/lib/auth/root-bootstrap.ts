import { getDb, newId, nowIso, withPlatformAdminTransaction, withTransaction, type DbClient } from '@/lib/db/client';
import { hashPasswordAsync, validatePrivilegedPasswordPolicy } from './crypto';
import { BUILTIN_PLATFORM_ROLE_SLUGS } from './platform-rbac';
import { provisionPlatformTotpCredentials, verifyTotpSecretCode } from './totp';
import { recordAuditLog } from '@/lib/domain/audit';
import { AuthError } from './errors';

export interface RootBootstrapInput {
  email: string;
  fullName: string;
  phone?: string;
  password: string;
  /**
   * Optional verification code from authenticator if interactive setup confirms TOTP immediately.
   * TOTP credentials + recovery codes are ALWAYS provisioned and enabled for Root Admin.
   */
  verifyTotpCode?: string;
  requireInitialPasswordChange?: boolean;
}

export interface RootBootstrapResult {
  userId: string;
  profileId: string;
  email: string;
  fullName: string;
  role: 'root_admin';
  totp: {
    base32Secret: string;
    otpauthUri: string;
    recoveryCodes: string[];
  };
  mustChangePassword: boolean;
}

/**
 * Explicitly establishes the single Level 1 Root Admin account.
 * Fails closed if ANY root_admin already exists or if the email already belongs to another account.
 * Never triggered by public registration, email matching, invitations, or login flows.
 */
export async function bootstrapRootAdmin(
  input: RootBootstrapInput,
  dbOverride?: DbClient
): Promise<RootBootstrapResult> {
  const email = String(input.email || '').trim().toLowerCase();
  const fullName = String(input.fullName || '').trim();
  const phone = String(input.phone || '').trim();

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AuthError('Valid institutional email is required for Root Admin bootstrap', 400, 'INVALID_EMAIL');
  }
  if (!fullName || fullName.length < 3) {
    throw new AuthError('Root Admin full name must be at least 3 characters', 400, 'INVALID_NAME');
  }

  const pwCheck = validatePrivilegedPasswordPolicy(input.password);
  if (!pwCheck.valid) {
    throw new AuthError(pwCheck.error, 400, 'WEAK_PASSWORD');
  }

  const passwordHash = await hashPasswordAsync(pwCheck.password);
  const runInsideTx = async (tx: DbClient): Promise<RootBootstrapResult> => {
    if (tx.dialect === 'postgres') {
      await tx.prepare(`SELECT pg_advisory_xact_lock(772025001)`).get();
    }

    const existingRoot = (await tx
      .prepare(
        `SELECT id FROM users
         WHERE portal_type = 'platform_admin' AND platform_role = ?
         LIMIT 1`
      )
      .get(BUILTIN_PLATFORM_ROLE_SLUGS.ROOT_ADMIN)) as { id: string } | undefined;

    if (existingRoot) {
      throw new AuthError(
        'Root Admin has already been bootstrapped. Multiple unauthorized Root Admin bootstraps are prohibited.',
        409,
        'ROOT_ADMIN_ALREADY_EXISTS'
      );
    }

    const emailInUse = (await tx
      .prepare(`SELECT id, portal_type, platform_role FROM users WHERE LOWER(email) = ? LIMIT 1`)
      .get(email)) as { id: string; portal_type: string; platform_role: string } | undefined;

    if (emailInUse) {
      throw new AuthError(
        'Target bootstrap email belongs to an existing account. Existing business or Super Admin accounts cannot be promoted via bootstrap.',
        409,
        'BOOTSTRAP_EMAIL_IN_USE'
      );
    }

    const rootRole = (await tx
      .prepare(`SELECT id FROM platform_roles WHERE slug = ? AND hierarchy_level = 1 AND is_active = 1 LIMIT 1`)
      .get(BUILTIN_PLATFORM_ROLE_SLUGS.ROOT_ADMIN)) as { id: string } | undefined;

    if (!rootRole) {
      throw new AuthError(
        'Root Admin role definition missing. Ensure Migration 025 / platform schema is initialized.',
        500,
        'ROOT_ROLE_MISSING'
      );
    }

    const userId = newId('usr_root');
    const profileId = newId('pstf');
    const now = nowIso();
    const mustChange = input.requireInitialPasswordChange ? 1 : 0;

    await tx
      .prepare(
        `INSERT INTO users (
           id, email, phone, password_hash, full_name, portal_type, platform_role,
           email_verified, email_verified_at, is_active, must_change_password, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'platform_admin', ?, 1, ?, 1, ?, ?, ?)`
      )
      .run(
        userId,
        email,
        phone,
        passwordHash,
        fullName,
        BUILTIN_PLATFORM_ROLE_SLUGS.ROOT_ADMIN,
        now,
        mustChange,
        now,
        now
      );

    await tx
      .prepare(
        `INSERT INTO platform_staff_profiles (
           id, user_id, role_id, department, job_title,
           supervisor_user_id, managing_super_admin_id,
           account_status, employment_status, invitation_status,
           can_manage_cross_team, mfa_enforced, created_by_user_id, activated_at, created_at, updated_at
         ) VALUES (?, ?, ?, 'Executive Governance', 'Root Admin / Platform Owner', NULL, NULL, 'active', 'active', 'accepted', 1, 1, ?, ?, ?, ?)`
      )
      .run(profileId, userId, rootRole.id, userId, now, now, now);

    // Mandatory TOTP + recovery codes provisioned atomically
    const totp = await provisionPlatformTotpCredentials(tx, {
      userId,
      email,
      enableImmediately: true,
    });

    if (input.verifyTotpCode) {
      const codeRes = verifyTotpSecretCode(totp.base32Secret, input.verifyTotpCode);
      if (!codeRes.valid) {
        throw new AuthError(
          'Provided TOTP verification code did not match generated Root Admin authenticator secret.',
          400,
          'INVALID_TOTP_CODE'
        );
      }
    }

    await recordAuditLog(tx, {
      businessId: null,
      actorUserId: userId,
      actorName: fullName,
      action: 'root_admin_bootstrapped',
      entityType: 'platform_staff',
      entityId: userId,
      newValue: {
        email,
        role: BUILTIN_PLATFORM_ROLE_SLUGS.ROOT_ADMIN,
        hierarchyLevel: 1,
        mfaEnforced: true,
        totpEnabled: true,
        recoveryCodesIssued: totp.recoveryCodes.length,
        mustChangePassword: Boolean(mustChange),
      },
    });

    return {
      userId,
      profileId,
      email,
      fullName,
      role: 'root_admin',
      totp,
      mustChangePassword: Boolean(mustChange),
    };
  };

  try {
    if (dbOverride) {
      return await runInsideTx(dbOverride);
    }
    const db = await getDb();
    if (db.dialect === 'postgres') {
      return await withPlatformAdminTransaction('bootstrap_root_admin', runInsideTx);
    }
    return await withTransaction(runInsideTx);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err || '');
    const code = (err as { code?: string })?.code;
    if (
      code === '23505' ||
      code === 'SQLITE_CONSTRAINT_UNIQUE' ||
      /idx_users_single.*root_admin|UNIQUE constraint failed/i.test(msg)
    ) {
      throw new AuthError(
        'Root Admin has already been bootstrapped. Multiple unauthorized Root Admin bootstraps are prohibited.',
        409,
        'ROOT_ADMIN_ALREADY_EXISTS'
      );
    }
    throw err;
  }
}
