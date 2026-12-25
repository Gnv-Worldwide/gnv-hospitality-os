import {
  getDb,
  newId,
  nowIso,
  withPlatformAdminTransaction,
  withTransaction,
  type DbClient,
} from '@/lib/db/client';
import {
  generateToken,
  hashPasswordAsync,
  hashToken,
  validatePrivilegedPasswordPolicy,
} from '@/lib/auth/crypto';
import { AuthError } from '@/lib/auth/errors';
import {
  assertPlatformAuthorityCanAssignRoleAndPermissions,
  BUILTIN_PLATFORM_ROLE_SLUGS,
  normalizeAndValidatePlatformPermissions,
  parsePlatformPermissionOverrides,
  PLATFORM_HIERARCHY_LEVELS,
  PLATFORM_PERMISSIONS,
  resolvePlatformAuthority,
  ROOT_EXCLUSIVE_PERMISSIONS,
  sanitizePermissionsForHierarchy,
  type PlatformAuthority,
  type PlatformHierarchyLevel,
  type PlatformPermission,
} from '@/lib/auth/platform-rbac';
import { provisionPlatformTotpCredentials, verifyAndActivatePlatformTotp } from '@/lib/auth/totp';
import { revokeAllSessionsForUser } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { sendTransactionalEmail } from '@/lib/email/mailer';
import { getBrandContactConfig } from '@/lib/config/brand-contact';
import { escapeHtml } from '@/lib/email/templates';

let platformInviteEmailObserver:
  | ((event: { email: string; invitationId: string; rawToken: string; action: 'invite' | 'resend' }) => void)
  | null = null;

export function setPlatformInviteEmailObserver(
  fn: ((event: { email: string; invitationId: string; rawToken: string; action: 'invite' | 'resend' }) => void) | null
): void {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    platformInviteEmailObserver = fn;
  }
}

async function dispatchPlatformStaffInviteEmail(params: {
  email: string;
  fullName: string;
  roleName: string;
  department: string;
  invitedByName: string;
  expiresAt: string;
  rawToken: string;
  invitationId: string;
  action: 'invite' | 'resend';
}) {
  platformInviteEmailObserver?.({
    email: params.email,
    invitationId: params.invitationId,
    rawToken: params.rawToken,
    action: params.action,
  });
  const baseUrl = (process.env.NEXT_PUBLIC_APP_URL || 'https://hospitalityos.ng').replace(/\/$/, '');
  const brand = getBrandContactConfig();
  const acceptUrl = `${baseUrl}/gnv-staff/accept-invite?token=${encodeURIComponent(params.rawToken)}`;
  const expText = new Date(params.expiresAt).toUTCString();
  const subject = `${brand.brandName} — GNV Platform Staff Invitation (${params.roleName})`;
  const text = [
    `Hello ${params.fullName},`,
    '',
    `${params.invitedByName} invited you to join ${brand.brandName} as ${params.roleName} (${params.department}).`,
    '',
    `Activate your account, set your password, and enroll mandatory 2FA/TOTP before ${expText}:`,
    acceptUrl,
    '',
    `This invitation link can only be used once.`,
  ].join('\n');
  const html = `<p>Hello <strong>${escapeHtml(params.fullName)}</strong>,</p>
<p>${escapeHtml(params.invitedByName)} invited you to join <strong>${escapeHtml(brand.brandName)}</strong> internal platform operations as <strong>${escapeHtml(params.roleName)}</strong> (${escapeHtml(params.department)}).</p>
<p>Complete your password setup and mandatory authenticator (TOTP MFA) enrollment before <strong>${escapeHtml(expText)}</strong>:</p>
<p><a href="${escapeHtml(acceptUrl)}" style="display:inline-block;padding:10px 18px;border-radius:10px;background:#0284c7;color:#ffffff;font-weight:700;text-decoration:none;">Accept GNV Invitation</a></p>
<p style="font-size:12px;color:#64748b;">Or copy this link: ${escapeHtml(acceptUrl)}</p>`;

  try {
    await sendTransactionalEmail({
      to: params.email,
      subject,
      text,
      html,
    });
  } catch {
    // Non-blocking in local/test or if external email provider is temporarily unavailable
  }
}

function runPlatformWrite<T>(
  actorUserId: string,
  fn: (tx: DbClient) => Promise<T>,
  dbOverride?: DbClient
): Promise<T> {
  if (dbOverride) {
    return fn(dbOverride);
  }
  return getDb().then((db) =>
    db.dialect === 'postgres' ? withPlatformAdminTransaction(actorUserId, fn) : withTransaction(fn)
  );
}

function parseJsonArray(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((v) => String(v || '').trim()).filter(Boolean);
  if (typeof raw === 'string') {
    try {
      const p = JSON.parse(raw);
      return Array.isArray(p) ? p.map((v) => String(v || '').trim()).filter(Boolean) : [];
    } catch {
      return [];
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// Platform Role Registry Operations
// ---------------------------------------------------------------------------

export async function listPlatformRoles(db: DbClient, caller: PlatformAuthority) {
  if (caller.isRootAdmin) {
    return db
      .prepare(`SELECT * FROM platform_roles ORDER BY hierarchy_level ASC, is_system DESC, name ASC`)
      .all();
  }
  return db
    .prepare(
      `SELECT * FROM platform_roles WHERE hierarchy_level >= 2 ORDER BY hierarchy_level ASC, is_system DESC, name ASC`
    )
    .all();
}

export async function createPlatformRole(
  caller: PlatformAuthority,
  input: {
    slug: string;
    name: string;
    description?: string;
    permissions: unknown;
    hierarchyLevel?: number;
  },
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin && (!caller.isSuperAdmin || !caller.permissionsSet.has(PLATFORM_PERMISSIONS.ROLES_MANAGE))) {
    throw new AuthError('Insufficient authority to create platform roles', 403, 'FORBIDDEN_ROLE_MANAGEMENT');
  }

  const slug = String(input.slug || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const name = String(input.name || '').trim();
  const description = String(input.description || '').trim();

  if (!slug || slug.length < 3 || slug.length > 64) {
    throw new AuthError('Role slug must be 3–64 lowercase characters/underscores', 400, 'INVALID_ROLE_SLUG');
  }
  if (!name || name.length < 3) {
    throw new AuthError('Role name is required', 400, 'INVALID_ROLE_NAME');
  }

  const requestedLevel = Number(input.hierarchyLevel ?? PLATFORM_HIERARCHY_LEVELS.SPECIALIST);
  if (requestedLevel !== PLATFORM_HIERARCHY_LEVELS.SPECIALIST) {
    throw new AuthError(
      'Custom roles are strictly Level 3 specialist roles. Only one Root Admin and one Super Admin rank exist.',
      400,
      'INVALID_HIERARCHY_LEVEL'
    );
  }

  const { valid, invalid } = normalizeAndValidatePlatformPermissions(input.permissions);
  if (invalid.length > 0) {
    throw new AuthError(`Unknown permission(s): ${invalid.join(', ')}`, 400, 'INVALID_PERMISSIONS');
  }

  for (const p of valid) {
    if (ROOT_EXCLUSIVE_PERMISSIONS.has(p)) {
      throw new AuthError(
        `Permission "${p}" is exclusively reserved for Level 1 Root Admin`,
        403,
        'FORBIDDEN_PERMISSION_ESCALATION'
      );
    }
    if (!caller.isRootAdmin && !caller.permissionsSet.has(p)) {
      throw new AuthError(
        `Super Admin cannot create a role with permission beyond their own authority: ${p}`,
        403,
        'FORBIDDEN_PERMISSION_ESCALATION'
      );
    }
  }

  const cleanPerms = sanitizePermissionsForHierarchy(PLATFORM_HIERARCHY_LEVELS.SPECIALIST, valid);

  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const existing = await tx
        .prepare(`SELECT id FROM platform_roles WHERE slug = ? LIMIT 1`)
        .get(slug);
      if (existing) {
        throw new AuthError('A platform role with this slug already exists', 409, 'ROLE_EXISTS');
      }

      const roleId = newId('prole');
      const now = nowIso();
      await tx
        .prepare(
          `INSERT INTO platform_roles (id, slug, name, description, hierarchy_level, permissions_json, is_system, is_active, created_by_user_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`
        )
        .run(
          roleId,
          slug,
          name,
          description,
          PLATFORM_HIERARCHY_LEVELS.SPECIALIST,
          JSON.stringify(cleanPerms),
          caller.userId,
          now,
          now
        );

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: 'platform_role_created',
        entityType: 'platform_role',
        entityId: roleId,
        newValue: { slug, name, hierarchyLevel: 3, permissions: cleanPerms },
      });

      return tx.prepare(`SELECT * FROM platform_roles WHERE id = ?`).get(roleId);
    },
    dbOverride
  );
}

export async function updatePlatformRole(
  caller: PlatformAuthority,
  roleId: string,
  input: {
    name?: string;
    description?: string;
    permissions?: unknown;
    isActive?: boolean;
  },
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin && (!caller.isSuperAdmin || !caller.permissionsSet.has(PLATFORM_PERMISSIONS.ROLES_MANAGE))) {
    throw new AuthError('Insufficient authority to modify platform roles', 403, 'FORBIDDEN_ROLE_MANAGEMENT');
  }

  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const roleRow = (await tx
        .prepare(`SELECT * FROM platform_roles WHERE id = ? LIMIT 1`)
        .get(roleId)) as Record<string, unknown> | undefined;
      if (!roleRow) {
        throw new AuthError('Platform role not found', 404, 'ROLE_NOT_FOUND');
      }

      const level = Number(roleRow.hierarchy_level) as PlatformHierarchyLevel;
      const slug = String(roleRow.slug);

      if (level === 1 || slug === BUILTIN_PLATFORM_ROLE_SLUGS.ROOT_ADMIN) {
        throw new AuthError('Root Admin role definition cannot be modified or deactivated', 403, 'FORBIDDEN_ROOT_ROLE');
      }

      if (level === 2 && !caller.isRootAdmin) {
        throw new AuthError('Only Root Admin can modify the Level 2 Super Admin role', 403, 'FORBIDDEN_ROOT_ADMIN');
      }

      if (input.isActive === false && Number(roleRow.is_system) === 1 && level <= 2) {
        throw new AuthError('Built-in Root and Super Admin roles cannot be deactivated', 403, 'FORBIDDEN_ROLE_DEACTIVATION');
      }

      let nextPerms: PlatformPermission[] = normalizeAndValidatePlatformPermissions(
        parseJsonArray(roleRow.permissions_json)
      ).valid;

      if (input.permissions !== undefined) {
        const { valid, invalid } = normalizeAndValidatePlatformPermissions(input.permissions);
        if (invalid.length > 0) {
          throw new AuthError(`Unknown permission(s): ${invalid.join(', ')}`, 400, 'INVALID_PERMISSIONS');
        }
        for (const p of valid) {
          if (ROOT_EXCLUSIVE_PERMISSIONS.has(p)) {
            throw new AuthError(
              `Permission "${p}" is exclusively reserved for Level 1 Root Admin`,
              403,
              'FORBIDDEN_PERMISSION_ESCALATION'
            );
          }
          if (!caller.isRootAdmin && !caller.permissionsSet.has(p)) {
            throw new AuthError(
              `Cannot assign permission beyond caller authority: ${p}`,
              403,
              'FORBIDDEN_PERMISSION_ESCALATION'
            );
          }
        }
        nextPerms = sanitizePermissionsForHierarchy(level, valid);
      }

      const nextName = input.name !== undefined ? String(input.name).trim() : String(roleRow.name);
      const nextDesc =
        input.description !== undefined ? String(input.description).trim() : String(roleRow.description || '');
      const nextActive = input.isActive !== undefined ? (input.isActive ? 1 : 0) : Number(roleRow.is_active);
      const now = nowIso();

      await tx
        .prepare(
          `UPDATE platform_roles
           SET name = ?, description = ?, permissions_json = ?, is_active = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextName, nextDesc, JSON.stringify(nextPerms), nextActive, now, roleId);

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: 'platform_role_updated',
        entityType: 'platform_role',
        entityId: roleId,
        previousValue: {
          name: roleRow.name,
          isActive: Number(roleRow.is_active) === 1,
          permissions: parseJsonArray(roleRow.permissions_json),
        },
        newValue: {
          name: nextName,
          isActive: nextActive === 1,
          permissions: nextPerms,
        },
      });

      return tx.prepare(`SELECT * FROM platform_roles WHERE id = ?`).get(roleId);
    },
    dbOverride
  );
}

// ---------------------------------------------------------------------------
// Internal Team & Staff Queries (Enforcing Super Admin Team Boundaries)
// ---------------------------------------------------------------------------

async function getTargetRoleRow(tx: DbClient, roleIdOrSlug: string): Promise<Record<string, unknown>> {
  const clean = String(roleIdOrSlug || '').trim();
  const row = (await tx
    .prepare(`SELECT * FROM platform_roles WHERE (id = ? OR slug = ?) AND is_active = 1 LIMIT 1`)
    .get(clean, clean)) as Record<string, unknown> | undefined;
  if (!row) {
    throw new AuthError('Target platform role not found or inactive', 400, 'INVALID_ROLE');
  }
  return row;
}

async function assertValidManagingSuperAdmin(tx: DbClient, superAdminUserId: string | null): Promise<string | null> {
  if (!superAdminUserId) return null;
  const clean = superAdminUserId.trim();
  const row = (await tx
    .prepare(
      `SELECT u.id, u.portal_type, u.platform_role, u.is_active,
              p.account_status, r.hierarchy_level
       FROM users u
       LEFT JOIN platform_staff_profiles p ON p.user_id = u.id
       LEFT JOIN platform_roles r ON r.id = p.role_id
       WHERE u.id = ? LIMIT 1`
    )
    .get(clean)) as Record<string, unknown> | undefined;
  if (
    !row ||
    row.portal_type !== 'platform_admin' ||
    Number(row.is_active) !== 1 ||
    (row.account_status && row.account_status !== 'active') ||
    (Number(row.hierarchy_level || 0) !== 2 && row.platform_role !== BUILTIN_PLATFORM_ROLE_SLUGS.SUPER_ADMIN)
  ) {
    throw new AuthError('Managing Super Admin must be an active Level 2 Super Admin', 400, 'INVALID_MANAGING_SUPER_ADMIN');
  }
  return String(row.id);
}

function buildEffectiveRoleAndOverridePermissions(
  roleRow: Record<string, unknown>,
  rawOverrides?: { grants?: unknown; revokes?: unknown }
): {
  hierarchyLevel: PlatformHierarchyLevel;
  effectivePermissions: PlatformPermission[];
  cleanOverrides: { grants: PlatformPermission[]; revokes: PlatformPermission[] };
} {
  const level = Number(roleRow.hierarchy_level) as PlatformHierarchyLevel;
  const basePerms = normalizeAndValidatePlatformPermissions(parseJsonArray(roleRow.permissions_json)).valid;
  const overrides = parsePlatformPermissionOverrides(rawOverrides || {});
  if (rawOverrides?.grants !== undefined) {
    const chk = normalizeAndValidatePlatformPermissions(rawOverrides.grants);
    if (chk.invalid.length > 0) {
      throw new AuthError(`Unknown permission grant(s): ${chk.invalid.join(', ')}`, 400, 'INVALID_PERMISSIONS');
    }
  }
  if (rawOverrides?.revokes !== undefined) {
    const chk = normalizeAndValidatePlatformPermissions(rawOverrides.revokes);
    if (chk.invalid.length > 0) {
      throw new AuthError(`Unknown permission revoke(s): ${chk.invalid.join(', ')}`, 400, 'INVALID_PERMISSIONS');
    }
  }
  const revokeSet = new Set(overrides.revokes);
  const effectivePermissions = sanitizePermissionsForHierarchy(level, [
    ...basePerms.filter((p) => !revokeSet.has(p)),
    ...overrides.grants.filter((p) => !revokeSet.has(p)),
  ]);
  return { hierarchyLevel: level, effectivePermissions, cleanOverrides: overrides };
}

export async function listPlatformStaff(db: DbClient, caller: PlatformAuthority) {
  if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_VIEW)) {
    throw new AuthError('Missing permission to list GNV internal staff', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }

  const rows = (await db
    .prepare(
      `SELECT u.id AS user_id, u.email, u.phone, u.full_name, u.platform_role, u.is_active AS user_active, u.must_change_password,
              p.id AS profile_id, p.role_id, p.department, p.job_title,
              p.supervisor_user_id, p.managing_super_admin_id,
              p.account_status, p.employment_status, p.invitation_status,
              p.custom_permissions_json, p.assigned_business_ids_json, p.assigned_branch_ids_json,
              p.can_manage_cross_team, p.mfa_enforced, p.created_by_user_id,
              p.activated_at, p.last_login_at, p.suspended_at, p.suspended_reason,
              p.deactivated_at, p.deactivated_reason, p.created_at,
              r.slug AS role_slug, r.name AS role_name, r.hierarchy_level, r.permissions_json AS role_permissions_json,
              COALESCE(m.totp_enabled, 0) AS totp_enabled,
              sup.full_name AS supervisor_name,
              sa.full_name AS managing_super_admin_name
       FROM users u
       LEFT JOIN platform_staff_profiles p ON p.user_id = u.id
       LEFT JOIN platform_roles r ON r.id = p.role_id
       LEFT JOIN platform_mfa_credentials m ON m.user_id = u.id
       LEFT JOIN users sup ON sup.id = p.supervisor_user_id
       LEFT JOIN users sa ON sa.id = p.managing_super_admin_id
       WHERE u.portal_type = 'platform_admin'
       ORDER BY COALESCE(r.hierarchy_level, 3) ASC, u.created_at ASC`
    )
    .all()) as Array<Record<string, unknown>>;

  return rows.filter((row) => {
    if (caller.isRootAdmin) return true;
    const level = Number(row.hierarchy_level || 3);
    if (level <= 1) return false;
    if (level === 2 && String(row.user_id) !== caller.userId && !caller.canManageCrossTeam) {
      return false;
    }
    if (caller.isSuperAdmin) {
      if (caller.canManageCrossTeam) return level >= 2;
      return (
        String(row.user_id) === caller.userId ||
        row.managing_super_admin_id === caller.userId ||
        row.supervisor_user_id === caller.userId
      );
    }
    return String(row.user_id) === caller.userId;
  });
}

// ---------------------------------------------------------------------------
// Direct Platform Account Creation (Root Admin & Scoped Super Admin)
// ---------------------------------------------------------------------------

export async function createPlatformStaffAccount(
  caller: PlatformAuthority,
  input: {
    email: string;
    fullName: string;
    phone?: string;
    password: string;
    roleSlugOrId: string;
    department?: string;
    jobTitle?: string;
    supervisorUserId?: string | null;
    managingSuperAdminId?: string | null;
    permissionOverrides?: { grants?: unknown; revokes?: unknown };
    assignedBusinessIds?: string[];
    assignedBranchIds?: string[];
    requirePasswordChange?: boolean;
  },
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_MANAGE)) {
    throw new AuthError('Missing permission to create GNV platform staff', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }

  const email = String(input.email || '').trim().toLowerCase();
  const fullName = String(input.fullName || '').trim();
  const phone = String(input.phone || '').trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AuthError('Valid work email address is required', 400, 'INVALID_EMAIL');
  }
  if (!fullName || fullName.length < 2) {
    throw new AuthError('Staff full name is required', 400, 'INVALID_NAME');
  }

  const pwCheck = validatePrivilegedPasswordPolicy(input.password);
  if (!pwCheck.valid) {
    throw new AuthError(pwCheck.error, 400, 'WEAK_PASSWORD');
  }

  const passwordHash = await hashPasswordAsync(pwCheck.password);

  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const targetRole = await getTargetRoleRow(tx, input.roleSlugOrId);
      const roleSlug = String(targetRole.slug);
      const { hierarchyLevel, effectivePermissions, cleanOverrides } = buildEffectiveRoleAndOverridePermissions(
        targetRole,
        input.permissionOverrides
      );

      if (hierarchyLevel === PLATFORM_HIERARCHY_LEVELS.SUPER_ADMIN && !caller.isRootAdmin) {
        throw new AuthError('Only Root Admin can create Super Admin accounts', 403, 'FORBIDDEN_ROLE_ESCALATION');
      }
      if (hierarchyLevel === PLATFORM_HIERARCHY_LEVELS.SUPER_ADMIN && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.ADMIN_CREATE)) {
        throw new AuthError('Root Admin admin.create permission required', 403, 'FORBIDDEN_ROLE_ESCALATION');
      }

      let resolvedSuperAdminId: string | null = null;
      if (hierarchyLevel === PLATFORM_HIERARCHY_LEVELS.SPECIALIST) {
        if (caller.isSuperAdmin && !caller.canManageCrossTeam) {
          resolvedSuperAdminId = caller.userId;
        } else if (input.managingSuperAdminId !== undefined) {
          resolvedSuperAdminId = await assertValidManagingSuperAdmin(tx, input.managingSuperAdminId);
        } else if (caller.isSuperAdmin) {
          resolvedSuperAdminId = caller.userId;
        }
      }

      assertPlatformAuthorityCanAssignRoleAndPermissions(caller, {
        targetRoleSlug: roleSlug,
        targetHierarchyLevel: hierarchyLevel,
        targetPermissions: effectivePermissions,
        targetManagingSuperAdminId: resolvedSuperAdminId,
      });

      const emailExists = await tx
        .prepare(`SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1`)
        .get(email);
      if (emailExists) {
        throw new AuthError('An account with this email already exists', 409, 'EMAIL_EXISTS');
      }

      let supervisorId: string | null = input.supervisorUserId ? String(input.supervisorUserId).trim() : null;
      if (!supervisorId && resolvedSuperAdminId) supervisorId = resolvedSuperAdminId;
      if (supervisorId) {
        const sup = await tx
          .prepare(`SELECT id FROM users WHERE id = ? AND portal_type = 'platform_admin' AND is_active = 1 LIMIT 1`)
          .get(supervisorId);
        if (!sup) {
          throw new AuthError('Supervisor must be an active platform staff user', 400, 'INVALID_SUPERVISOR');
        }
      }

      const assignedBusinessIds = Array.from(
        new Set((input.assignedBusinessIds || []).map((x) => String(x || '').trim()).filter(Boolean))
      );
      const assignedBranchIds = Array.from(
        new Set((input.assignedBranchIds || []).map((x) => String(x || '').trim()).filter(Boolean))
      );

      const userId = newId(hierarchyLevel === 2 ? 'usr_sa' : 'usr_gnv');
      const profileId = newId('pstf');
      const now = nowIso();
      const mustChange = input.requirePasswordChange === false ? 0 : 1;

      await tx
        .prepare(
          `INSERT INTO users (
             id, email, phone, password_hash, full_name, portal_type, platform_role,
             email_verified, email_verified_at, is_active, must_change_password, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'platform_admin', ?, 1, ?, 1, ?, ?, ?)`
        )
        .run(userId, email, phone, passwordHash, fullName, roleSlug, now, mustChange, now, now);

      await tx
        .prepare(
          `INSERT INTO platform_staff_profiles (
             id, user_id, role_id, department, job_title,
             supervisor_user_id, managing_super_admin_id,
             account_status, employment_status, invitation_status,
             custom_permissions_json, assigned_business_ids_json, assigned_branch_ids_json,
             can_manage_cross_team, mfa_enforced, created_by_user_id, activated_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'active', 'not_invited', ?, ?, ?, 0, 1, ?, ?, ?, ?)`
        )
        .run(
          profileId,
          userId,
          String(targetRole.id),
          String(input.department || (hierarchyLevel === 2 ? 'Executive Operations' : 'Support')).trim(),
          String(input.jobTitle || targetRole.name).trim(),
          supervisorId,
          resolvedSuperAdminId,
          JSON.stringify(cleanOverrides),
          JSON.stringify(assignedBusinessIds),
          JSON.stringify(assignedBranchIds),
          caller.userId,
          now,
          now,
          now
        );

      const totp = await provisionPlatformTotpCredentials(tx, {
        userId,
        email,
        enableImmediately: false,
      });

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: hierarchyLevel === 2 ? 'super_admin_account_created' : 'platform_staff_account_created',
        entityType: 'platform_staff',
        entityId: userId,
        newValue: {
          email,
          fullName,
          roleSlug,
          hierarchyLevel,
          managingSuperAdminId: resolvedSuperAdminId,
          supervisorUserId: supervisorId,
          permissions: effectivePermissions,
          assignedBusinessIds,
        },
      });

      return {
        userId,
        profileId,
        email,
        fullName,
        roleSlug,
        hierarchyLevel,
        managingSuperAdminId: resolvedSuperAdminId,
        supervisorUserId: supervisorId,
        permissions: effectivePermissions,
        mustChangePassword: Boolean(mustChange),
        mfaProvisioning: {
          otpauthUri: totp.otpauthUri,
          base32Secret: totp.base32Secret,
          recoveryCodes: totp.recoveryCodes,
        },
      };
    },
    dbOverride
  );
}

// ---------------------------------------------------------------------------
// Secure Platform Staff Invitations
// ---------------------------------------------------------------------------

export async function invitePlatformStaff(
  caller: PlatformAuthority,
  input: {
    email: string;
    fullName: string;
    phone?: string;
    roleSlugOrId: string;
    department?: string;
    jobTitle?: string;
    supervisorUserId?: string | null;
    managingSuperAdminId?: string | null;
    permissionOverrides?: { grants?: unknown; revokes?: unknown };
    assignedBusinessIds?: string[];
    assignedBranchIds?: string[];
    ttlHours?: number;
  },
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_INVITE)) {
    throw new AuthError('Missing permission to invite GNV internal staff', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }

  const email = String(input.email || '').trim().toLowerCase();
  const fullName = String(input.fullName || '').trim();
  const phone = String(input.phone || '').trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AuthError('Valid email address is required', 400, 'INVALID_EMAIL');
  }
  if (!fullName || fullName.length < 2) {
    throw new AuthError('Full name is required', 400, 'INVALID_NAME');
  }

  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const targetRole = await getTargetRoleRow(tx, input.roleSlugOrId);
      const roleSlug = String(targetRole.slug);
      const { hierarchyLevel, effectivePermissions, cleanOverrides } = buildEffectiveRoleAndOverridePermissions(
        targetRole,
        input.permissionOverrides
      );

      let resolvedSuperAdminId: string | null = null;
      if (hierarchyLevel === PLATFORM_HIERARCHY_LEVELS.SPECIALIST) {
        if (caller.isSuperAdmin && !caller.canManageCrossTeam) {
          resolvedSuperAdminId = caller.userId;
        } else if (input.managingSuperAdminId !== undefined) {
          resolvedSuperAdminId = await assertValidManagingSuperAdmin(tx, input.managingSuperAdminId);
        } else if (caller.isSuperAdmin) {
          resolvedSuperAdminId = caller.userId;
        }
      }

      assertPlatformAuthorityCanAssignRoleAndPermissions(caller, {
        targetRoleSlug: roleSlug,
        targetHierarchyLevel: hierarchyLevel,
        targetPermissions: effectivePermissions,
        targetManagingSuperAdminId: resolvedSuperAdminId,
      });

      const existingUser = await tx
        .prepare(`SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1`)
        .get(email);
      if (existingUser) {
        throw new AuthError('User account with this email already exists', 409, 'EMAIL_EXISTS');
      }

      const now = nowIso();
      await tx
        .prepare(
          `UPDATE platform_staff_invitations
           SET status = 'revoked', revoked_at = ?, revoked_by_user_id = ?
           WHERE LOWER(email) = ? AND status = 'pending'`
        )
        .run(now, caller.userId, email);

      const rawToken = generateToken(32);
      const tokenHash = hashToken(rawToken);
      const inviteId = newId('pinv');
      const ttlMs = Math.min(168, Math.max(1, Number(input.ttlHours || 48))) * 3600 * 1000;
      const expiresAt = new Date(Date.now() + ttlMs).toISOString();

      await tx
        .prepare(
          `INSERT INTO platform_staff_invitations (
             id, email, full_name, phone, role_id, department, job_title,
             supervisor_user_id, managing_super_admin_id,
             custom_permissions_json, assigned_business_ids_json, assigned_branch_ids_json,
             token_hash, status, invited_by_user_id, invited_by_name, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
        )
        .run(
          inviteId,
          email,
          fullName,
          phone,
          String(targetRole.id),
          String(input.department || (hierarchyLevel === 2 ? 'Executive Operations' : 'Support')).trim(),
          String(input.jobTitle || targetRole.name).trim(),
          input.supervisorUserId ? String(input.supervisorUserId).trim() : resolvedSuperAdminId,
          resolvedSuperAdminId,
          JSON.stringify(cleanOverrides),
          JSON.stringify(input.assignedBusinessIds || []),
          JSON.stringify(input.assignedBranchIds || []),
          tokenHash,
          caller.userId,
          caller.fullName,
          expiresAt,
          now
        );

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: 'platform_staff_invited',
        entityType: 'platform_staff_invitation',
        entityId: inviteId,
        newValue: {
          email,
          roleSlug,
          hierarchyLevel,
          managingSuperAdminId: resolvedSuperAdminId,
          expiresAt,
        },
      });

      return {
        invitationId: inviteId,
        email,
        fullName,
        roleSlug,
        roleName: String(targetRole.name || roleSlug),
        department: String(input.department || (hierarchyLevel === 2 ? 'Executive Operations' : 'Support')).trim(),
        hierarchyLevel,
        expiresAt,
        invitationToken: process.env.NODE_ENV === 'production' ? undefined : rawToken,
        _rawTokenForDispatch: rawToken,
      };
    },
    dbOverride
  ).then(async (res) => {
    const raw = res._rawTokenForDispatch;
    await dispatchPlatformStaffInviteEmail({
      email: res.email,
      fullName: res.fullName,
      roleName: res.roleName,
      department: res.department,
      invitedByName: caller.fullName,
      expiresAt: res.expiresAt,
      rawToken: raw,
      invitationId: res.invitationId,
      action: 'invite',
    });
    const { _rawTokenForDispatch: _omit, ...publicRes } = res;
    void _omit;
    return publicRes;
  });
}

export async function acceptPlatformStaffInvitation(
  input: {
    rawToken: string;
    password: string;
    fullName?: string;
    phone?: string;
    verifyTotpCode?: string;
  },
  dbOverride?: DbClient
) {
  const token = String(input.rawToken || '').trim();
  if (!token) {
    throw new AuthError('Invitation token is required', 400, 'INVALID_TOKEN');
  }

  const pwCheck = validatePrivilegedPasswordPolicy(input.password);
  if (!pwCheck.valid) {
    throw new AuthError(pwCheck.error, 400, 'WEAK_PASSWORD');
  }
  const passwordHash = await hashPasswordAsync(pwCheck.password);
  const tokenHash = hashToken(token);

  return runPlatformWrite(
    'platform_invite_acceptance',
    async (tx) => {
      const inv = (await tx
        .prepare(
          `SELECT i.*, r.slug AS role_slug, r.hierarchy_level
           FROM platform_staff_invitations i
           JOIN platform_roles r ON r.id = i.role_id
           WHERE i.token_hash = ? LIMIT 1`
        )
        .get(tokenHash)) as Record<string, unknown> | undefined;

      if (!inv) {
        throw new AuthError('Invitation not found', 404, 'INVITE_NOT_FOUND');
      }
      if (inv.status !== 'pending') {
        throw new AuthError(`Invitation is ${inv.status} and cannot be accepted`, 400, 'INVITE_NOT_PENDING');
      }
      if (new Date(String(inv.expires_at)).getTime() <= Date.now()) {
        await tx
          .prepare(`UPDATE platform_staff_invitations SET status = 'expired' WHERE id = ?`)
          .run(inv.id);
        throw new AuthError('Invitation has expired', 410, 'INVITE_EXPIRED');
      }

      if (String(inv.role_slug) === BUILTIN_PLATFORM_ROLE_SLUGS.ROOT_ADMIN || Number(inv.hierarchy_level) === 1) {
        throw new AuthError('Root Admin accounts cannot be created through invitations', 403, 'FORBIDDEN_ROOT_ESCALATION');
      }

      const email = String(inv.email).trim().toLowerCase();
      const dupUser = await tx.prepare(`SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1`).get(email);
      if (dupUser) {
        throw new AuthError('An account with this email already exists', 409, 'EMAIL_EXISTS');
      }

      const now = nowIso();
      const fullName = String(input.fullName || inv.full_name).trim();
      const phone = String(input.phone ?? inv.phone ?? '').trim();
      const level = Number(inv.hierarchy_level) as PlatformHierarchyLevel;
      const userId = newId(level === 2 ? 'usr_sa' : 'usr_gnv');
      const profileId = newId('pstf');

      await tx
        .prepare(
          `INSERT INTO users (
             id, email, phone, password_hash, full_name, portal_type, platform_role,
             email_verified, email_verified_at, is_active, must_change_password, password_changed_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'platform_admin', ?, 1, ?, 1, 0, ?, ?, ?)`
        )
        .run(userId, email, phone, passwordHash, fullName, String(inv.role_slug), now, now, now, now);

      await tx
        .prepare(
          `INSERT INTO platform_staff_profiles (
             id, user_id, role_id, department, job_title,
             supervisor_user_id, managing_super_admin_id,
             account_status, employment_status, invitation_status,
             custom_permissions_json, assigned_business_ids_json, assigned_branch_ids_json,
             can_manage_cross_team, mfa_enforced, created_by_user_id, activated_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'active', 'accepted', ?, ?, ?, 0, 1, ?, ?, ?, ?)`
        )
        .run(
          profileId,
          userId,
          String(inv.role_id),
          String(inv.department || 'Support'),
          String(inv.job_title || ''),
          inv.supervisor_user_id ? String(inv.supervisor_user_id) : null,
          inv.managing_super_admin_id ? String(inv.managing_super_admin_id) : null,
          String(inv.custom_permissions_json || '{"grants":[],"revokes":[]}'),
          String(inv.assigned_business_ids_json || '[]'),
          String(inv.assigned_branch_ids_json || '[]'),
          inv.invited_by_user_id ? String(inv.invited_by_user_id) : null,
          now,
          now,
          now
        );

      const totp = await provisionPlatformTotpCredentials(tx, {
        userId,
        email,
        enableImmediately: false,
      });

      if (input.verifyTotpCode) {
        const res = await verifyAndActivatePlatformTotp(tx, userId, input.verifyTotpCode);
        if (!res.activated) {
          throw new AuthError(res.reason || 'Invalid TOTP verification code', 400, 'INVALID_TOTP_CODE');
        }
      }

      const upd = await tx
        .prepare(
          `UPDATE platform_staff_invitations
           SET status = 'accepted', accepted_at = ?, accepted_user_id = ?
           WHERE id = ? AND status = 'pending'`
        )
        .run(now, userId, inv.id);

      if (Number(upd.changes || 0) === 0) {
        throw new AuthError('Invitation has already been accepted or revoked', 409, 'INVITE_ALREADY_CONSUMED');
      }

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: userId,
        actorName: fullName,
        action: 'platform_staff_invitation_accepted',
        entityType: 'platform_staff',
        entityId: userId,
        newValue: {
          invitationId: inv.id,
          email,
          roleSlug: inv.role_slug,
          hierarchyLevel: level,
        },
      });

      return {
        userId,
        profileId,
        email,
        fullName,
        roleSlug: String(inv.role_slug),
        hierarchyLevel: level,
        mfaProvisioning: {
          otpauthUri: totp.otpauthUri,
          base32Secret: totp.base32Secret,
          recoveryCodes: totp.recoveryCodes,
        },
      };
    },
    dbOverride
  );
}

// ---------------------------------------------------------------------------
// Staff Authority Updates, Team Transfers, Lifecycle & Session Revocation
// ---------------------------------------------------------------------------

async function loadTargetStaffForMutation(
  tx: DbClient,
  caller: PlatformAuthority,
  targetUserId: string
): Promise<PlatformAuthority> {
  if (targetUserId === caller.userId) {
    throw new AuthError('You cannot modify your own role, permissions, or account status', 403, 'FORBIDDEN_SELF_MODIFICATION');
  }
  const target = await resolvePlatformAuthority(tx, targetUserId).catch(async (err) => {
    // Allow Root/Super Admin to reactivate a suspended/deactivated staff user cleanly
    const row = (await tx
      .prepare(
        `SELECT u.id AS user_id, u.email, u.full_name, u.portal_type, u.platform_role,
                p.id AS profile_id, p.role_id, p.department, p.job_title, p.supervisor_user_id,
                p.managing_super_admin_id, p.account_status, p.employment_status, p.custom_permissions_json,
                p.assigned_business_ids_json, p.assigned_branch_ids_json, p.can_manage_cross_team, p.mfa_enforced,
                r.slug AS role_slug, r.name AS role_name, r.hierarchy_level, r.permissions_json AS role_permissions_json,
                COALESCE(m.totp_enabled, 0) AS totp_enabled
         FROM users u
         JOIN platform_staff_profiles p ON p.user_id = u.id
         JOIN platform_roles r ON r.id = p.role_id
         LEFT JOIN platform_mfa_credentials m ON m.user_id = u.id
         WHERE u.id = ? AND u.portal_type = 'platform_admin' LIMIT 1`
      )
      .get(targetUserId)) as Record<string, unknown> | undefined;
    if (!row) throw err;
    const lvl = Number(row.hierarchy_level) as PlatformHierarchyLevel;
    return {
      userId: String(row.user_id),
      email: String(row.email),
      fullName: String(row.full_name),
      roleId: String(row.role_id),
      roleSlug: String(row.role_slug),
      roleName: String(row.role_name),
      hierarchyLevel: lvl,
      department: String(row.department || ''),
      jobTitle: String(row.job_title || ''),
      supervisorUserId: row.supervisor_user_id ? String(row.supervisor_user_id) : null,
      managingSuperAdminId: row.managing_super_admin_id ? String(row.managing_super_admin_id) : null,
      accountStatus: String(row.account_status || 'deactivated'),
      employmentStatus: String(row.employment_status || 'terminated'),
      canManageCrossTeam: Number(row.can_manage_cross_team ?? 0) === 1,
      assignedBusinessIds: parseJsonArray(row.assigned_business_ids_json),
      assignedBranchIds: parseJsonArray(row.assigned_branch_ids_json),
      mfaEnforced: Number(row.mfa_enforced ?? 1) === 1,
      totpEnabled: Number(row.totp_enabled ?? 0) === 1,
      permissions: [],
      permissionsSet: new Set<string>(),
      isRootAdmin: lvl === 1,
      isSuperAdmin: lvl === 2,
      isSpecialistStaff: lvl === 3,
    } satisfies PlatformAuthority;
  });

  if (target.isRootAdmin) {
    throw new AuthError('Level 1 Root Admin accounts cannot be altered or suspended by staff endpoints', 403, 'FORBIDDEN_ROOT_ADMIN');
  }
  if (!caller.isRootAdmin) {
    if (!caller.isSuperAdmin) {
      throw new AuthError('Specialist staff cannot modify platform staff accounts', 403, 'FORBIDDEN_HIERARCHY');
    }
    if (target.hierarchyLevel <= 2) {
      throw new AuthError('Super Admins cannot modify another Super Admin or Root Admin', 403, 'FORBIDDEN_ROLE_ESCALATION');
    }
    if (target.managingSuperAdminId !== caller.userId && !caller.canManageCrossTeam) {
      throw new AuthError('You can only manage specialist staff assigned to your own team', 403, 'FORBIDDEN_CROSS_TEAM');
    }
  }
  return target;
}

export async function updatePlatformStaffAuthority(
  caller: PlatformAuthority,
  targetUserId: string,
  input: {
    roleSlugOrId?: string;
    department?: string;
    jobTitle?: string;
    supervisorUserId?: string | null;
    permissionOverrides?: { grants?: unknown; revokes?: unknown };
    assignedBusinessIds?: string[];
    assignedBranchIds?: string[];
    canManageCrossTeam?: boolean;
  },
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_MANAGE)) {
    throw new AuthError('Missing permission to update staff permissions', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }

  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const target = await loadTargetStaffForMutation(tx, caller, targetUserId);
      if (target.hierarchyLevel === 2 && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.ADMIN_MANAGE)) {
        throw new AuthError('Only Root Admin can update Super Admin authority', 403, 'FORBIDDEN_ROOT_ADMIN');
      }

      const targetRole = await getTargetRoleRow(tx, input.roleSlugOrId ?? target.roleId);
      const { hierarchyLevel, effectivePermissions, cleanOverrides } = buildEffectiveRoleAndOverridePermissions(
        targetRole,
        input.permissionOverrides
      );

      assertPlatformAuthorityCanAssignRoleAndPermissions(caller, {
        targetRoleSlug: String(targetRole.slug),
        targetHierarchyLevel: hierarchyLevel,
        targetPermissions: effectivePermissions,
        targetUserId,
        targetManagingSuperAdminId: target.managingSuperAdminId,
      });

      const nextDept = input.department !== undefined ? String(input.department).trim() : target.department;
      const nextJob = input.jobTitle !== undefined ? String(input.jobTitle).trim() : target.jobTitle;
      const nextSup =
        input.supervisorUserId !== undefined
          ? input.supervisorUserId
            ? String(input.supervisorUserId).trim()
            : null
          : target.supervisorUserId;
      const nextBizIds =
        input.assignedBusinessIds !== undefined
          ? Array.from(new Set(input.assignedBusinessIds.map((x) => String(x).trim()).filter(Boolean)))
          : target.assignedBusinessIds;
      const nextBranchIds =
        input.assignedBranchIds !== undefined
          ? Array.from(new Set(input.assignedBranchIds.map((x) => String(x).trim()).filter(Boolean)))
          : target.assignedBranchIds;
      const nextCrossTeam =
        input.canManageCrossTeam !== undefined
          ? caller.isRootAdmin
            ? input.canManageCrossTeam
              ? 1
              : 0
            : (() => {
                throw new AuthError('Only Root Admin can grant cross-team supervision authority', 403, 'FORBIDDEN_ROOT_ADMIN');
              })()
          : target.canManageCrossTeam
          ? 1
          : 0;

      const now = nowIso();
      await tx
        .prepare(`UPDATE users SET platform_role = ?, updated_at = ? WHERE id = ?`)
        .run(String(targetRole.slug), now, targetUserId);

      await tx
        .prepare(
          `UPDATE platform_staff_profiles
           SET role_id = ?, department = ?, job_title = ?, supervisor_user_id = ?,
               custom_permissions_json = ?, assigned_business_ids_json = ?, assigned_branch_ids_json = ?,
               can_manage_cross_team = ?, updated_at = ?
           WHERE user_id = ?`
        )
        .run(
          String(targetRole.id),
          nextDept,
          nextJob,
          nextSup,
          JSON.stringify(cleanOverrides),
          JSON.stringify(nextBizIds),
          JSON.stringify(nextBranchIds),
          nextCrossTeam,
          now,
          targetUserId
        );

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: 'platform_staff_authority_updated',
        entityType: 'platform_staff',
        entityId: targetUserId,
        previousValue: {
          roleSlug: target.roleSlug,
          permissions: target.permissions,
          assignedBusinessIds: target.assignedBusinessIds,
        },
        newValue: {
          roleSlug: String(targetRole.slug),
          permissions: effectivePermissions,
          assignedBusinessIds: nextBizIds,
          canManageCrossTeam: nextCrossTeam === 1,
        },
      });

      return resolvePlatformAuthority(tx, targetUserId);
    },
    dbOverride
  );
}

export async function transferPlatformStaffTeam(
  caller: PlatformAuthority,
  targetUserId: string,
  input: {
    toSuperAdminId: string | null;
    toSupervisorUserId?: string | null;
    reason: string;
  },
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin || !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_TRANSFER)) {
    throw new AuthError('Only Root Admin can transfer internal staff between Super Admin teams', 403, 'FORBIDDEN_ROOT_ADMIN');
  }
  const reason = String(input.reason || '').trim();
  if (!reason) {
    throw new AuthError('Transfer reason is required for audit trail', 400, 'REASON_REQUIRED');
  }

  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const target = await loadTargetStaffForMutation(tx, caller, targetUserId);
      if (target.hierarchyLevel !== PLATFORM_HIERARCHY_LEVELS.SPECIALIST) {
        throw new AuthError('Only Level 3 specialist staff belong to Super Admin teams', 400, 'INVALID_TRANSFER_TARGET');
      }
      const nextSuperAdminId = await assertValidManagingSuperAdmin(tx, input.toSuperAdminId);
      const nextSupervisorId =
        input.toSupervisorUserId !== undefined
          ? input.toSupervisorUserId
            ? String(input.toSupervisorUserId).trim()
            : null
          : nextSuperAdminId;
      const now = nowIso();

      await tx
        .prepare(
          `UPDATE platform_staff_profiles
           SET managing_super_admin_id = ?, supervisor_user_id = ?, updated_at = ?
           WHERE user_id = ?`
        )
        .run(nextSuperAdminId, nextSupervisorId, now, targetUserId);

      await tx
        .prepare(
          `INSERT INTO platform_staff_team_transfers (
             id, staff_user_id, from_super_admin_id, to_super_admin_id,
             from_supervisor_user_id, to_supervisor_user_id, reason, transferred_by_user_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newId('pxfer'),
          targetUserId,
          target.managingSuperAdminId,
          nextSuperAdminId,
          target.supervisorUserId,
          nextSupervisorId,
          reason,
          caller.userId,
          now
        );

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: 'platform_staff_team_transferred',
        entityType: 'platform_staff',
        entityId: targetUserId,
        previousValue: {
          managingSuperAdminId: target.managingSuperAdminId,
          supervisorUserId: target.supervisorUserId,
        },
        newValue: {
          managingSuperAdminId: nextSuperAdminId,
          supervisorUserId: nextSupervisorId,
          reason,
        },
      });

      return {
        userId: targetUserId,
        fromSuperAdminId: target.managingSuperAdminId,
        toSuperAdminId: nextSuperAdminId,
        supervisorUserId: nextSupervisorId,
      };
    },
    dbOverride
  );
}

export async function updatePlatformStaffStatus(
  caller: PlatformAuthority,
  targetUserId: string,
  input: {
    status: 'active' | 'suspended' | 'deactivated';
    reason: string;
    reassignTicketsToUserId?: string | null;
  },
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_MANAGE)) {
    throw new AuthError('Missing permission to change staff account status', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }
  const reason = String(input.reason || '').trim();
  if (!reason) {
    throw new AuthError('A clear reason is required when changing staff account status', 400, 'REASON_REQUIRED');
  }

  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const target = await loadTargetStaffForMutation(tx, caller, targetUserId);
      if (target.hierarchyLevel === 2 && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.ADMIN_MANAGE)) {
        throw new AuthError('Only Root Admin can suspend, deactivate, or reactivate a Super Admin account', 403, 'FORBIDDEN_ROOT_ADMIN');
      }

      const now = nowIso();
      const userActive = input.status === 'active' ? 1 : 0;
      const employmentStatus =
        input.status === 'active' ? 'active' : input.status === 'suspended' ? 'suspended' : 'terminated';

      await tx
        .prepare(`UPDATE users SET is_active = ?, updated_at = ? WHERE id = ?`)
        .run(userActive, now, targetUserId);

      if (input.status === 'active') {
        await tx
          .prepare(
            `UPDATE platform_staff_profiles
             SET account_status = 'active', employment_status = 'active',
                 activated_at = COALESCE(activated_at, ?), updated_at = ?
             WHERE user_id = ?`
          )
          .run(now, now, targetUserId);
      } else if (input.status === 'suspended') {
        await tx
          .prepare(
            `UPDATE platform_staff_profiles
             SET account_status = 'suspended', employment_status = 'suspended',
                 suspended_at = ?, suspended_reason = ?, updated_at = ?
             WHERE user_id = ?`
          )
          .run(now, reason, now, targetUserId);
        await revokeAllSessionsForUser(tx, targetUserId);
      } else {
        await tx
          .prepare(
            `UPDATE platform_staff_profiles
             SET account_status = 'deactivated', employment_status = 'terminated',
                 deactivated_at = ?, deactivated_reason = ?, updated_at = ?
             WHERE user_id = ?`
          )
          .run(now, reason, now, targetUserId);
        await revokeAllSessionsForUser(tx, targetUserId);
      }

      let reassignedCount = 0;
      if (input.status !== 'active' && input.reassignTicketsToUserId) {
        const res = await reassignOffboardedStaffWork(
          caller,
          { fromUserId: targetUserId, toUserId: input.reassignTicketsToUserId, reason },
          tx
        );
        reassignedCount = res.reassignedCount;
      }

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: `platform_staff_${input.status}`,
        entityType: 'platform_staff',
        entityId: targetUserId,
        previousValue: { accountStatus: target.accountStatus, employmentStatus: target.employmentStatus },
        newValue: { accountStatus: input.status, employmentStatus, reason, reassignedTickets: reassignedCount },
      });

      return {
        userId: targetUserId,
        status: input.status,
        sessionsRevoked: input.status !== 'active',
        reassignedTickets: reassignedCount,
      };
    },
    dbOverride
  );
}

export async function revokePlatformStaffSessionsByAdmin(
  caller: PlatformAuthority,
  targetUserId: string,
  reason: string,
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_SESSIONS_REVOKE)) {
    throw new AuthError('Missing permission to revoke platform staff sessions', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }
  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const target = await loadTargetStaffForMutation(tx, caller, targetUserId);
      if (target.hierarchyLevel === 2 && !caller.isRootAdmin) {
        throw new AuthError('Only Root Admin can revoke a Super Admin session', 403, 'FORBIDDEN_ROOT_ADMIN');
      }
      await revokeAllSessionsForUser(tx, targetUserId);
      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: 'platform_staff_sessions_revoked',
        entityType: 'platform_staff',
        entityId: targetUserId,
        newValue: { reason: String(reason || 'Administrative revocation') },
      });
      return { ok: true, userId: targetUserId };
    },
    dbOverride
  );
}

export async function resetPlatformStaffMfaByRoot(
  caller: PlatformAuthority,
  targetUserId: string,
  reason: string,
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin) {
    throw new AuthError('Only Level 1 Root Admin can reset subordinate MFA', 403, 'FORBIDDEN_ROOT_ADMIN');
  }
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new AuthError('A documented reason is required to reset staff MFA', 400, 'REASON_REQUIRED');
  }
  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const target = await loadTargetStaffForMutation(tx, caller, targetUserId);
      const now = nowIso();
      await tx
        .prepare(
          `UPDATE platform_mfa_credentials
           SET totp_enabled = 0, totp_secret_encrypted = '', totp_verified_at = NULL,
               last_totp_step = NULL, recovery_codes_hash_json = '[]', recovery_codes_remaining = 0, updated_at = ?
           WHERE user_id = ?`
        )
        .run(now, target.userId);
      await revokeAllSessionsForUser(tx, target.userId);
      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: 'platform_staff_mfa_reset',
        entityType: 'platform_staff',
        entityId: target.userId,
        newValue: { reason: cleanReason, targetRole: target.roleSlug },
      });
      return { userId: target.userId, totpEnabled: false, sessionsRevoked: true };
    },
    dbOverride
  );
}

export async function reassignOffboardedStaffWork(
  caller: PlatformAuthority,
  params: { fromUserId: string; toUserId: string; reason?: string },
  dbOverride?: DbClient
) {
  if (
    !caller.isRootAdmin &&
    !caller.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_ASSIGN) &&
    !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_MANAGE)
  ) {
    throw new AuthError('Insufficient authority to reassign support tickets', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }

  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const replacement = await resolvePlatformAuthority(tx, params.toUserId);
      if (replacement.accountStatus !== 'active') {
        throw new AuthError('Replacement assignee must be an active platform employee', 400, 'INVALID_ASSIGNEE');
      }

      if (!caller.isRootAdmin) {
        const source = await loadTargetStaffForMutation(tx, caller, params.fromUserId);
        if (source.managingSuperAdminId !== caller.userId && !caller.canManageCrossTeam) {
          throw new AuthError('Cannot reassign tickets outside your supervised team', 403, 'FORBIDDEN_CROSS_TEAM');
        }
      }

      const now = nowIso();
      const upd = await tx
        .prepare(
          `UPDATE support_tickets
           SET assigned_to_user_id = ?,
               status = CASE WHEN status = 'open' THEN 'assigned' ELSE status END,
               updated_at = ?
           WHERE assigned_to_user_id = ? AND status NOT IN ('resolved', 'closed')`
        )
        .run(replacement.userId, now, params.fromUserId);

      // Also update team_super_admin_id if tickets were under an offboarded Super Admin
      await tx
        .prepare(
          `UPDATE support_tickets
           SET team_super_admin_id = ?, updated_at = ?
           WHERE team_super_admin_id = ? AND status NOT IN ('resolved', 'closed')`
        )
        .run(replacement.userId, now, params.fromUserId);

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: 'platform_staff_tickets_reassigned',
        entityType: 'support_ticket_batch',
        entityId: params.fromUserId,
        newValue: {
          fromUserId: params.fromUserId,
          toUserId: replacement.userId,
          reassignedCount: Number(upd.changes || 0),
          reason: params.reason || 'Team/account reassignment',
        },
      });

      return { reassignedCount: Number(upd.changes || 0), toUserId: replacement.userId };
    },
    dbOverride
  );
}

// ---------------------------------------------------------------------------
// Invitation Listing, Resend & Revocation (Token Hash / Raw Secret Never Exposed)
// ---------------------------------------------------------------------------

export async function listPlatformStaffInvitations(db: DbClient, caller: PlatformAuthority) {
  if (
    !caller.isRootAdmin &&
    !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_INVITE) &&
    !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_VIEW)
  ) {
    throw new AuthError('Missing permission to view platform staff invitations', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }

  const rows = (await db
    .prepare(
      `SELECT i.id, i.email, i.full_name, i.phone, i.role_id, i.department, i.job_title,
              i.supervisor_user_id, i.managing_super_admin_id, i.status,
              i.invited_by_user_id, i.invited_by_name, i.expires_at,
              i.accepted_at, i.accepted_user_id, i.revoked_at, i.created_at,
              r.slug AS role_slug, r.name AS role_name, r.hierarchy_level
       FROM platform_staff_invitations i
       JOIN platform_roles r ON r.id = i.role_id
       ORDER BY i.created_at DESC LIMIT 100`
    )
    .all()) as Array<Record<string, unknown>>;

  const nowMs = Date.now();
  return rows
    .filter((row) => {
      if (caller.isRootAdmin) return true;
      const lvl = Number(row.hierarchy_level || 3);
      if (lvl <= 1) return false;
      if (caller.isSuperAdmin) {
        if (caller.canManageCrossTeam) return lvl >= 2;
        return (
          lvl === 3 &&
          (row.managing_super_admin_id === caller.userId ||
            row.invited_by_user_id === caller.userId ||
            row.supervisor_user_id === caller.userId)
        );
      }
      return false;
    })
    .map((row) => {
      const expired =
        row.status === 'pending' && new Date(String(row.expires_at)).getTime() <= nowMs;
      return {
        ...row,
        status: expired ? 'expired' : row.status,
      };
    });
}

export async function resendPlatformStaffInvitation(
  caller: PlatformAuthority,
  inviteId: string,
  ttlHours = 48,
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_INVITE)) {
    throw new AuthError('Missing permission to resend platform invitations', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }

  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const inv = (await tx
        .prepare(
          `SELECT i.*, r.slug AS role_slug, r.name AS role_name, r.hierarchy_level
           FROM platform_staff_invitations i
           JOIN platform_roles r ON r.id = i.role_id
           WHERE i.id = ? LIMIT 1`
        )
        .get(inviteId)) as Record<string, unknown> | undefined;

      if (!inv) {
        throw new AuthError('Invitation not found', 404, 'INVITE_NOT_FOUND');
      }
      if (inv.status === 'accepted' || inv.status === 'revoked') {
        throw new AuthError(`Cannot resend an invitation that is already ${inv.status}`, 400, 'INVALID_INVITE_STATE');
      }

      const level = Number(inv.hierarchy_level || 3) as PlatformHierarchyLevel;
      if (
        !caller.isRootAdmin &&
        (level <= 2 ||
          (!caller.canManageCrossTeam &&
            inv.managing_super_admin_id !== caller.userId &&
            inv.invited_by_user_id !== caller.userId))
      ) {
        throw new AuthError('Cannot resend invitations outside your supervised team', 403, 'FORBIDDEN_CROSS_TEAM');
      }

      const rawToken = generateToken(32);
      const tokenHash = hashToken(rawToken);
      const ttlMs = Math.min(168, Math.max(1, Number(ttlHours || 48))) * 3600 * 1000;
      const expiresAt = new Date(Date.now() + ttlMs).toISOString();

      await tx
        .prepare(
          `UPDATE platform_staff_invitations
           SET token_hash = ?, status = 'pending', expires_at = ?
           WHERE id = ?`
        )
        .run(tokenHash, expiresAt, inviteId);

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: 'platform_staff_invitation_resent',
        entityType: 'platform_staff_invitation',
        entityId: inviteId,
        newValue: { email: inv.email, roleSlug: inv.role_slug, expiresAt },
      });

      return {
        invitationId: String(inv.id),
        email: String(inv.email),
        fullName: String(inv.full_name),
        roleSlug: String(inv.role_slug),
        roleName: String(inv.role_name || inv.role_slug),
        department: String(inv.department || 'Support'),
        expiresAt,
        invitationToken: process.env.NODE_ENV === 'production' ? undefined : rawToken,
        _rawTokenForDispatch: rawToken,
      };
    },
    dbOverride
  ).then(async (res) => {
    await dispatchPlatformStaffInviteEmail({
      email: res.email,
      fullName: res.fullName,
      roleName: res.roleName,
      department: res.department,
      invitedByName: caller.fullName,
      expiresAt: res.expiresAt,
      rawToken: res._rawTokenForDispatch,
      invitationId: res.invitationId,
      action: 'resend',
    });
    const { _rawTokenForDispatch: _omit, ...publicRes } = res;
    void _omit;
    return publicRes;
  });
}

export async function revokePlatformStaffInvitation(
  caller: PlatformAuthority,
  inviteId: string,
  reason = 'Revoked by administrator',
  dbOverride?: DbClient
) {
  if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_INVITE)) {
    throw new AuthError('Missing permission to revoke platform invitations', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }

  return runPlatformWrite(
    caller.userId,
    async (tx) => {
      const inv = (await tx
        .prepare(
          `SELECT i.*, r.hierarchy_level
           FROM platform_staff_invitations i
           JOIN platform_roles r ON r.id = i.role_id
           WHERE i.id = ? LIMIT 1`
        )
        .get(inviteId)) as Record<string, unknown> | undefined;

      if (!inv) {
        throw new AuthError('Invitation not found', 404, 'INVITE_NOT_FOUND');
      }
      if (inv.status === 'accepted') {
        throw new AuthError('Cannot revoke an already accepted invitation', 400, 'INVITE_ALREADY_ACCEPTED');
      }

      const level = Number(inv.hierarchy_level || 3);
      if (
        !caller.isRootAdmin &&
        (level <= 2 ||
          (!caller.canManageCrossTeam &&
            inv.managing_super_admin_id !== caller.userId &&
            inv.invited_by_user_id !== caller.userId))
      ) {
        throw new AuthError('Cannot revoke invitations outside your supervised team', 403, 'FORBIDDEN_CROSS_TEAM');
      }

      const now = nowIso();
      await tx
        .prepare(
          `UPDATE platform_staff_invitations
           SET status = 'revoked', revoked_at = ?, revoked_by_user_id = ?
           WHERE id = ?`
        )
        .run(now, caller.userId, inviteId);

      await recordAuditLog(tx, {
        businessId: null,
        actorUserId: caller.userId,
        actorName: caller.fullName,
        action: 'platform_staff_invitation_revoked',
        entityType: 'platform_staff_invitation',
        entityId: inviteId,
        newValue: { email: inv.email, reason },
      });

      return { invitationId: inviteId, status: 'revoked' as const };
    },
    dbOverride
  );
}
