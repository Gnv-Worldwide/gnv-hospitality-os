import { type DbClient, getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { AuthError } from './errors';
import { type AuthSession, requireSession } from './session';
import type { NextRequest } from 'next/server';
import {
  ALL_PLATFORM_PERMISSIONS,
  BUILTIN_PLATFORM_ROLE_SLUGS,
  PLATFORM_HIERARCHY_LEVELS,
  PLATFORM_PERMISSIONS,
  ROOT_EXCLUSIVE_PERMISSIONS,
  SPECIALIST_ROLE_DEFAULTS,
  SUPER_ADMIN_DEFAULT_PERMISSIONS,
  type PlatformHierarchyLevel,
  type PlatformPermission,
} from './platform-rbac-constants';

export {
  ALL_PLATFORM_PERMISSIONS,
  BUILTIN_PLATFORM_ROLE_SLUGS,
  PLATFORM_HIERARCHY_LEVELS,
  PLATFORM_PERMISSIONS,
  ROOT_EXCLUSIVE_PERMISSIONS,
  SPECIALIST_ROLE_DEFAULTS,
  SUPER_ADMIN_DEFAULT_PERMISSIONS,
  type PlatformHierarchyLevel,
  type PlatformPermission,
};

const VALID_PLATFORM_PERMISSION_SET = new Set<string>(ALL_PLATFORM_PERMISSIONS);

export interface PlatformPermissionOverrides {
  grants: PlatformPermission[];
  revokes: PlatformPermission[];
}

export interface PlatformAuthority {
  userId: string;
  email: string;
  fullName: string;
  roleId: string;
  roleSlug: string;
  roleName: string;
  hierarchyLevel: PlatformHierarchyLevel;
  department: string;
  jobTitle: string;
  supervisorUserId: string | null;
  managingSuperAdminId: string | null;
  accountStatus: string;
  employmentStatus: string;
  canManageCrossTeam: boolean;
  assignedBusinessIds: string[];
  assignedBranchIds: string[];
  mfaEnforced: boolean;
  totpEnabled: boolean;
  permissions: PlatformPermission[];
  permissionsSet: Set<string>;
  isRootAdmin: boolean;
  isSuperAdmin: boolean;
  isSpecialistStaff: boolean;
}

export function isValidPlatformPermission(p: unknown): p is PlatformPermission {
  return typeof p === 'string' && VALID_PLATFORM_PERMISSION_SET.has(p);
}

export function normalizeAndValidatePlatformPermissions(raw: unknown): {
  valid: PlatformPermission[];
  invalid: string[];
} {
  if (!Array.isArray(raw)) return { valid: [], invalid: ['(non-array)'] };
  const valid: PlatformPermission[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const val = typeof item === 'string' ? item.trim() : String(item ?? '');
    if (!isValidPlatformPermission(val)) {
      if (val) invalid.push(val);
      continue;
    }
    if (!seen.has(val)) {
      seen.add(val);
      valid.push(val);
    }
  }
  return { valid, invalid };
}

export function parsePlatformPermissionOverrides(raw: unknown): PlatformPermissionOverrides {
  const empty: PlatformPermissionOverrides = { grants: [], revokes: [] };
  if (!raw) return empty;
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return empty;
    }
  }
  if (!obj || typeof obj !== 'object') return empty;
  const r = obj as Record<string, unknown>;
  return {
    grants: normalizeAndValidatePlatformPermissions(r.grants).valid,
    revokes: normalizeAndValidatePlatformPermissions(r.revokes).valid,
  };
}

export function sanitizePermissionsForHierarchy(
  hierarchyLevel: PlatformHierarchyLevel,
  permissions: PlatformPermission[]
): PlatformPermission[] {
  if (hierarchyLevel === PLATFORM_HIERARCHY_LEVELS.ROOT_ADMIN) {
    return [...ALL_PLATFORM_PERMISSIONS];
  }
  const seen = new Set<PlatformPermission>();
  const out: PlatformPermission[] = [];
  for (const p of permissions) {
    if (!isValidPlatformPermission(p)) continue;
    if (ROOT_EXCLUSIVE_PERMISSIONS.has(p)) continue;
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim());
      }
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Resolves live authoritative platform RBAC state from the database (fail-closed).
 * Never derives Root Admin or Super Admin privileges from client-supplied cookies or emails.
 */
export async function resolvePlatformAuthority(
  db: DbClient,
  userId: string,
  options?: { inPlatformTx?: boolean }
): Promise<PlatformAuthority> {
  if (db.dialect === 'postgres' && !options?.inPlatformTx) {
    return withPlatformAdminTransaction(userId, (tx) =>
      resolvePlatformAuthority(tx, userId, { inPlatformTx: true })
    );
  }
  const row = (await db
    .prepare(
      `SELECT u.id AS user_id, u.email, u.full_name, u.portal_type, u.platform_role, u.is_active AS user_active,
              p.id AS profile_id, p.role_id, p.department, p.job_title,
              p.supervisor_user_id, p.managing_super_admin_id,
              p.account_status, p.employment_status, p.custom_permissions_json,
              p.assigned_business_ids_json, p.assigned_branch_ids_json,
              p.can_manage_cross_team, p.mfa_enforced,
              r.slug AS role_slug, r.name AS role_name, r.hierarchy_level, r.permissions_json AS role_permissions_json, r.is_active AS role_active,
              m.totp_enabled
       FROM users u
       LEFT JOIN platform_staff_profiles p ON p.user_id = u.id
       LEFT JOIN platform_roles r ON r.id = p.role_id
       LEFT JOIN platform_mfa_credentials m ON m.user_id = u.id
       WHERE u.id = ?
       LIMIT 1`
    )
    .get(userId)) as Record<string, unknown> | undefined;

  if (!row || row.portal_type !== 'platform_admin' || Number(row.user_active ?? 0) !== 1) {
    throw new AuthError('Active GNV platform account required', 403, 'FORBIDDEN_PLATFORM_ADMIN');
  }

  let roleId = row.role_id ? String(row.role_id) : '';
  let roleSlug = row.role_slug ? String(row.role_slug) : String(row.platform_role || '');
  let roleName = row.role_name ? String(row.role_name) : '';
  let hierarchyLevel = Number(row.hierarchy_level || 0) as PlatformHierarchyLevel;
  let basePermissions: PlatformPermission[] = [];

  if (!row.profile_id || !row.role_id) {
    // Graceful mapping ONLY for preserved pre-existing baseline super_admin/support_admin rows without a profile yet
    const legacySlug = String(row.platform_role || '');
    const roleRow = (await db
      .prepare(`SELECT * FROM platform_roles WHERE slug = ? AND is_active = 1 LIMIT 1`)
      .get(legacySlug)) as Record<string, unknown> | undefined;
    if (!roleRow) {
      throw new AuthError('Platform role is missing or inactive', 403, 'FORBIDDEN_PLATFORM_ROLE');
    }
    roleId = String(roleRow.id);
    roleSlug = String(roleRow.slug);
    roleName = String(roleRow.name);
    hierarchyLevel = Number(roleRow.hierarchy_level) as PlatformHierarchyLevel;
    basePermissions = normalizeAndValidatePlatformPermissions(
      parseJsonStringArray(roleRow.permissions_json)
    ).valid;
  } else {
    if (Number(row.role_active ?? 1) !== 1) {
      throw new AuthError('Assigned platform role is deactivated', 403, 'FORBIDDEN_PLATFORM_ROLE');
    }
    if (String(row.account_status || 'active') !== 'active') {
      throw new AuthError('Platform staff account is suspended or deactivated', 403, 'FORBIDDEN_ACCOUNT_INACTIVE');
    }
    if (['suspended', 'terminated'].includes(String(row.employment_status || 'active'))) {
      throw new AuthError('Platform staff employment status blocks access', 403, 'FORBIDDEN_ACCOUNT_INACTIVE');
    }
    basePermissions = normalizeAndValidatePlatformPermissions(
      parseJsonStringArray(row.role_permissions_json)
    ).valid;
  }

  if (hierarchyLevel !== 1 && hierarchyLevel !== 2 && hierarchyLevel !== 3) {
    throw new AuthError('Invalid platform hierarchy level', 403, 'FORBIDDEN_PLATFORM_ROLE');
  }

  let effectivePermissions: PlatformPermission[];
  if (hierarchyLevel === 1) {
    if (roleSlug !== BUILTIN_PLATFORM_ROLE_SLUGS.ROOT_ADMIN) {
      throw new AuthError('Invalid Root Admin binding', 403, 'FORBIDDEN_ROOT_ADMIN');
    }
    effectivePermissions = [...ALL_PLATFORM_PERMISSIONS];
  } else {
    const overrides = parsePlatformPermissionOverrides(row.custom_permissions_json);
    const revokeSet = new Set(overrides.revokes);
    const merged = [
      ...basePermissions.filter((p) => !revokeSet.has(p)),
      ...overrides.grants.filter((p) => !revokeSet.has(p)),
    ];
    effectivePermissions = sanitizePermissionsForHierarchy(hierarchyLevel, merged);
  }

  return {
    userId: String(row.user_id),
    email: String(row.email),
    fullName: String(row.full_name),
    roleId,
    roleSlug,
    roleName: roleName || roleSlug,
    hierarchyLevel,
    department: String(row.department || ''),
    jobTitle: String(row.job_title || ''),
    supervisorUserId: row.supervisor_user_id ? String(row.supervisor_user_id) : null,
    managingSuperAdminId: row.managing_super_admin_id ? String(row.managing_super_admin_id) : null,
    accountStatus: String(row.account_status || 'active'),
    employmentStatus: String(row.employment_status || 'active'),
    canManageCrossTeam: Number(row.can_manage_cross_team ?? 0) === 1 || hierarchyLevel === 1,
    assignedBusinessIds: parseJsonStringArray(row.assigned_business_ids_json),
    assignedBranchIds: parseJsonStringArray(row.assigned_branch_ids_json),
    mfaEnforced: Number(row.mfa_enforced ?? 1) === 1,
    totpEnabled: Number(row.totp_enabled ?? 0) === 1,
    permissions: effectivePermissions,
    permissionsSet: new Set(effectivePermissions),
    isRootAdmin: hierarchyLevel === 1,
    isSuperAdmin: hierarchyLevel === 2,
    isSpecialistStaff: hierarchyLevel === 3,
  };
}

export function assertRecentPlatformAuth(
  session: AuthSession,
  _authority: PlatformAuthority,
  maxAgeMs = 60 * 60 * 1000
): void {
  if (!session.mfaVerifiedAt) {
    throw new AuthError(
      'MFA verification required for this administrative operation',
      403,
      'MFA_VERIFICATION_REQUIRED'
    );
  }
  const verifiedMs = new Date(session.mfaVerifiedAt).getTime();
  if (!Number.isFinite(verifiedMs) || Date.now() - verifiedMs > maxAgeMs) {
    throw new AuthError(
      'Recent MFA authentication required. Please re-verify your authenticator code.',
      403,
      'RECENT_AUTH_REQUIRED'
    );
  }
}

export function getSpecialistScopedBusinessIds(
  authority: Pick<PlatformAuthority, 'isRootAdmin' | 'assignedBusinessIds'>
): string[] | null {
  if (authority.isRootAdmin || authority.assignedBusinessIds.length === 0) return null;
  return Array.from(new Set(authority.assignedBusinessIds.filter(Boolean)));
}

export function assertBusinessInSpecialistScope(
  authority: Pick<PlatformAuthority, 'isRootAdmin' | 'assignedBusinessIds'>,
  businessId: string | null | undefined,
  actionDescription = 'access this business account'
): void {
  const scopedIds = getSpecialistScopedBusinessIds(authority);
  if (!scopedIds) return;
  if (!businessId || !scopedIds.includes(businessId)) {
    throw new AuthError(`You are not authorized to ${actionDescription}`, 403, 'FORBIDDEN_BUSINESS_SCOPE');
  }
}

export function buildSqlBusinessScopeFilter(
  columnSql: string,
  allowedBusinessIds: string[] | null | undefined
): { clause: string; args: string[] } {
  if (!allowedBusinessIds || allowedBusinessIds.length === 0) {
    return { clause: '', args: [] };
  }
  const unique = Array.from(new Set(allowedBusinessIds.filter(Boolean)));
  const placeholders = unique.map(() => '?').join(', ');
  return { clause: `AND ${columnSql} IN (${placeholders})`, args: unique };
}

export async function requirePlatformPermission(
  sessionOrReq: NextRequest | AuthSession,
  permission: PlatformPermission | PlatformPermission[],
  options?: {
    db?: DbClient;
    inPlatformTx?: boolean;
    targetBusinessId?: string | null;
    requireRoot?: boolean;
    requireMfaVerified?: boolean;
    recentAuthMaxAgeMs?: number;
  }
): Promise<{ session: AuthSession; authority: PlatformAuthority }> {
  const session =
    'sessionId' in sessionOrReq ? sessionOrReq : await requireSession(sessionOrReq);

  if (session.portalType !== 'platform_admin') {
    throw new AuthError('GNV Platform Administrator authorization required', 403, 'FORBIDDEN_PLATFORM_ADMIN');
  }

  const db = options?.db ?? (await getDb());
  const authority = await resolvePlatformAuthority(db, session.userId, {
    inPlatformTx: options?.inPlatformTx,
  });

  if (options?.requireRoot && !authority.isRootAdmin) {
    throw new AuthError('Level 1 Root Admin authorization required', 403, 'FORBIDDEN_ROOT_ADMIN');
  }

  // Mandatory TOTP MFA on EVERY platform admin role (zero legacy bypass)
  if (!authority.totpEnabled) {
    throw new AuthError(
      'Mandatory TOTP authenticator MFA must be enrolled before accessing platform controls.',
      403,
      'MFA_ENROLLMENT_REQUIRED'
    );
  }
  assertRecentPlatformAuth(session, authority, options?.recentAuthMaxAgeMs ?? 60 * 60 * 1000);

  const requiredList = Array.isArray(permission) ? permission : [permission];
  if (!authority.isRootAdmin && !requiredList.some((p) => authority.permissionsSet.has(p))) {
    throw new AuthError(`Missing required platform permission: ${requiredList.join(' or ')}`, 403, 'FORBIDDEN_PLATFORM_PERMISSION');
  }

  if (
    options?.targetBusinessId &&
    !authority.isRootAdmin &&
    authority.assignedBusinessIds.length > 0 &&
    !authority.assignedBusinessIds.includes(options.targetBusinessId)
  ) {
    throw new AuthError(
      'You are not authorized to access this business account',
      403,
      'FORBIDDEN_BUSINESS_SCOPE'
    );
  }

  return { session, authority };
}

/**
 * Executes a platform-admin operation end-to-end inside a single `withPlatformAdminTransaction`
 * (on PostgreSQL: `SET LOCAL ROLE hospitality_rls_enforced` + `app.is_platform_admin = 'true'`)
 * so both permission resolution and handler queries enforce database RLS cleanly.
 */
export async function runWithPlatformAdminContext<T>(
  sessionOrReq: NextRequest | AuthSession,
  permission: PlatformPermission | PlatformPermission[],
  handler: (ctx: { session: AuthSession; authority: PlatformAuthority; tx: DbClient }) => Promise<T>,
  options?: {
    targetBusinessId?: string | null;
    requireRoot?: boolean;
    recentAuthMaxAgeMs?: number;
  }
): Promise<T> {
  const session = 'sessionId' in sessionOrReq ? sessionOrReq : await requireSession(sessionOrReq);
  if (session.portalType !== 'platform_admin') {
    throw new AuthError('GNV Platform Administrator authorization required', 403, 'FORBIDDEN_PLATFORM_ADMIN');
  }

  const db = await getDb();
  const exec = async (tx: DbClient) => {
    const { authority } = await requirePlatformPermission(session, permission, {
      db: tx,
      inPlatformTx: true,
      targetBusinessId: options?.targetBusinessId,
      requireRoot: options?.requireRoot,
      recentAuthMaxAgeMs: options?.recentAuthMaxAgeMs,
    });
    return handler({ session, authority, tx });
  };

  if (db.dialect === 'postgres') {
    return withPlatformAdminTransaction(session.userId, exec);
  }
  return exec(db);
}

/**
 * Enforces Level 1 -> Level 2 -> Level 3 staff creation, role editing, and team boundaries.
 */
export function assertPlatformAuthorityCanAssignRoleAndPermissions(
  caller: PlatformAuthority,
  params: {
    targetRoleSlug: string;
    targetHierarchyLevel: PlatformHierarchyLevel;
    targetPermissions: PlatformPermission[];
    targetUserId?: string;
    targetManagingSuperAdminId?: string | null;
    isSelf?: boolean;
  }
): void {
  if (params.isSelf || (params.targetUserId && params.targetUserId === caller.userId)) {
    throw new AuthError(
      'Platform employees cannot modify their own rank, role, or permissions',
      403,
      'FORBIDDEN_SELF_ESCALATION'
    );
  }

  if (
    params.targetHierarchyLevel === PLATFORM_HIERARCHY_LEVELS.ROOT_ADMIN ||
    params.targetRoleSlug === BUILTIN_PLATFORM_ROLE_SLUGS.ROOT_ADMIN
  ) {
    throw new AuthError(
      'Root Admin accounts cannot be created or assigned through staff management APIs',
      403,
      'FORBIDDEN_ROOT_ESCALATION'
    );
  }

  if (caller.isRootAdmin) {
    // Root Admin can assign Level 2 (super_admin) and any Level 3 specialist role.
    if (params.targetHierarchyLevel === 2 && params.targetRoleSlug !== BUILTIN_PLATFORM_ROLE_SLUGS.SUPER_ADMIN) {
      throw new AuthError(
        'Only one Super Admin rank (super_admin) is permitted at Level 2',
        400,
        'INVALID_SUPER_ADMIN_RANK'
      );
    }
    return;
  }

  if (!caller.isSuperAdmin) {
    throw new AuthError(
      'Specialist staff cannot create or manage administrator or internal staff accounts',
      403,
      'FORBIDDEN_HIERARCHY'
    );
  }

  // Level 2 Super Admin restrictions:
  if (params.targetHierarchyLevel !== PLATFORM_HIERARCHY_LEVELS.SPECIALIST) {
    throw new AuthError(
      'Super Admins can only create and manage Level 3 specialist staff, never another Super Admin or Root Admin',
      403,
      'FORBIDDEN_ROLE_ESCALATION'
    );
  }

  if (
    params.targetManagingSuperAdminId !== undefined &&
    params.targetManagingSuperAdminId !== caller.userId &&
    !caller.canManageCrossTeam
  ) {
    throw new AuthError(
      'Super Admins can only manage employees within their own supervised team',
      403,
      'FORBIDDEN_CROSS_TEAM'
    );
  }

  for (const perm of params.targetPermissions) {
    if (ROOT_EXCLUSIVE_PERMISSIONS.has(perm) || !caller.permissionsSet.has(perm)) {
      throw new AuthError(
        `You cannot grant a permission beyond your own authority: ${perm}`,
        403,
        'FORBIDDEN_PERMISSION_ESCALATION'
      );
    }
  }
}
