import { newId, type DbClient } from '@/lib/db/client';
import {
  getStaffRoleRank,
  isCompanyWideManagementRole,
  isManagementRole,
  isValidStaffRole,
  normalizeAndValidatePermissions,
  Permission,
  PERMISSIONS,
  ROLE_DEFAULT_PERMISSIONS,
  StaffRole,
} from '@/lib/auth/permissions';
import {
  assertSameBusinessOrAlert,
  AuthError,
  AuthSession,
  isBranchAuthorized,
  TrustedEmployeeAuthority,
} from '@/lib/auth/session';

const RESERVED_PLATFORM_ROLES = new Set([
  'root',
  'root_admin',
  'super_admin',
  'platform_admin',
  'support_admin',
  'operations_admin',
  'billing_admin',
  'technical_support',
]);

export function assertTrustedPermission(caller: TrustedEmployeeAuthority, permission: Permission): void {
  if (caller.isCeo) return;
  if (!caller.permissionsSet.has(permission)) {
    throw new AuthError(`Missing required permission: ${permission}`, 403, 'FORBIDDEN_PERMISSION');
  }
}

export function validateRequestedRole(rawRole: unknown): StaffRole {
  const normalized = typeof rawRole === 'string' ? rawRole.trim() : '';
  if (RESERVED_PLATFORM_ROLES.has(normalized.toLowerCase())) {
    throw new AuthError(
      'Platform administrator roles cannot be assigned by tenant users',
      403,
      'FORBIDDEN_ROLE_ESCALATION'
    );
  }
  if (!isValidStaffRole(normalized)) {
    throw new AuthError('Invalid employee role specified', 400, 'INVALID_ROLE');
  }
  return normalized;
}

export function validateRequestedPermissions(rawPermissions: unknown, roleForDefault: StaffRole): Permission[] {
  if (rawPermissions === undefined || rawPermissions === null) {
    return [...ROLE_DEFAULT_PERMISSIONS[roleForDefault]];
  }
  if (!Array.isArray(rawPermissions)) {
    throw new AuthError('Permissions must be provided as an array', 400, 'INVALID_PERMISSIONS');
  }
  const { valid, invalid } = normalizeAndValidatePermissions(rawPermissions);
  if (invalid.length > 0) {
    throw new AuthError(`Unrecognized permission(s): ${invalid.join(', ')}`, 400, 'INVALID_PERMISSIONS');
  }
  return valid;
}

export function assertCallerCanAssignAuthority(
  caller: TrustedEmployeeAuthority,
  targetRole: StaffRole,
  targetPermissions: Permission[],
  options?: { allowExistingCeoRetained?: boolean }
): void {
  if (targetRole === 'ceo' && !options?.allowExistingCeoRetained) {
    throw new AuthError(
      'A business can have only one CEO / owner account. Secondary CEO accounts cannot be created or promoted.',
      403,
      'FORBIDDEN_ROLE_ESCALATION'
    );
  }

  if (caller.isCeo) return;

  if (isManagementRole(targetRole)) {
    throw new AuthError(
      'Only the verified Business Owner / CEO can create, invite, or promote manager accounts.',
      403,
      'FORBIDDEN_ROLE_ESCALATION'
    );
  }

  if (getStaffRoleRank(targetRole) >= getStaffRoleRank(caller.role)) {
    throw new AuthError(
      'You cannot assign a role equal to or higher than your own authority',
      403,
      'FORBIDDEN_ROLE_ESCALATION'
    );
  }

  if (targetPermissions.includes(PERMISSIONS.BUSINESS_SETTINGS_MANAGE)) {
    throw new AuthError(
      'Only the business CEO can grant business settings permissions',
      403,
      'FORBIDDEN_PERMISSION_ESCALATION'
    );
  }

  for (const perm of targetPermissions) {
    if (!caller.permissionsSet.has(perm)) {
      throw new AuthError(
        `You cannot grant a permission you do not hold: ${perm}`,
        403,
        'FORBIDDEN_PERMISSION_ESCALATION'
      );
    }
  }
}

export async function validateDelegatedBranchIds(
  db: DbClient,
  businessId: string,
  caller: TrustedEmployeeAuthority,
  rawDelegated: unknown,
  primaryBranchId: string
): Promise<string[]> {
  if (rawDelegated === undefined || rawDelegated === null) {
    return [];
  }
  if (!isCompanyWideManagementRole(caller)) {
    throw new AuthError(
      'Only the business CEO or company-wide general manager can assign multi-branch delegations.',
      403,
      'FORBIDDEN_ROLE_ESCALATION'
    );
  }
  if (!Array.isArray(rawDelegated)) {
    throw new AuthError('delegatedBranchIds must be an array of branch IDs.', 400, 'INVALID_BRANCH_DELEGATION');
  }
  const uniqueIds = Array.from(
    new Set(
      rawDelegated
        .map((x) => (typeof x === 'string' ? x.trim() : ''))
        .filter((x) => x.length > 0 && x !== primaryBranchId)
    )
  );
  for (const brId of uniqueIds) {
    const br = (await db
      .prepare(`SELECT id, business_id, status FROM branches WHERE id = ? LIMIT 1`)
      .get(brId)) as { id: string; business_id: string; status?: string } | undefined;
    if (!br) {
      throw new AuthError(`Delegated branch ${brId} was not found.`, 404, 'BRANCH_NOT_FOUND');
    }
    if (String(br.business_id) !== businessId) {
      throw new AuthError('Cannot delegate access to a branch belonging to another business.', 403, 'FORBIDDEN_TENANT');
    }
    if (String(br.status || 'active') === 'archived') {
      throw new AuthError(`Cannot delegate an archived branch (${brId}).`, 409, 'BRANCH_ARCHIVED');
    }
  }
  return uniqueIds;
}

export async function resolveScopedBranchAndDepartment(
  db: DbClient,
  session: AuthSession & { businessId: string },
  caller: TrustedEmployeeAuthority,
  branchId: string,
  departmentId: string | null,
  options?: { allowClosedBranch?: boolean }
): Promise<void> {
  if (!isCompanyWideManagementRole(caller)) {
    if (!isBranchAuthorized(caller, branchId)) {
      throw new AuthError(
        'Branch managers can only manage employees within their assigned branch(es)',
        403,
        'FORBIDDEN_BRANCH'
      );
    }
  }

  const branch = (await db
    .prepare(`SELECT id, business_id, status FROM branches WHERE id = ?`)
    .get(branchId)) as { id: string; business_id: string; status?: string } | undefined;
  if (!branch) {
    throw new AuthError('Branch not found', 404, 'BRANCH_NOT_FOUND');
  }
  if (String(branch.business_id) !== session.businessId) {
    await assertSameBusinessOrAlert(session, String(branch.business_id), 'manage employee in foreign branch');
  }
  if (String(branch.status || 'active') === 'archived' && !options?.allowClosedBranch) {
    throw new AuthError('Cannot assign or transfer employees into an archived branch.', 409, 'BRANCH_ARCHIVED');
  }

  if (departmentId) {
    const dept = (await db
      .prepare(`SELECT id, business_id, branch_id FROM departments WHERE id = ?`)
      .get(departmentId)) as Record<string, unknown> | undefined;
    if (!dept) {
      throw new AuthError('Department not found in your business', 404, 'DEPARTMENT_NOT_FOUND');
    }
    if (String(dept.business_id) !== session.businessId) {
      await assertSameBusinessOrAlert(session, String(dept.business_id), 'assign employee to foreign department');
    }
    if (String(dept.branch_id) !== branchId) {
      throw new AuthError('Selected department does not belong to the selected branch', 400, 'INVALID_DEPARTMENT_BRANCH');
    }
  }
}

export async function notifyCeoWorkforceEvent(
  tx: DbClient,
  params: {
    businessId: string;
    title: string;
    message: string;
    category?: string;
    linkUrl?: string;
  }
): Promise<void> {
  const biz = (await tx
    .prepare(`SELECT owner_user_id FROM businesses WHERE id = ? LIMIT 1`)
    .get(params.businessId)) as { owner_user_id?: string | null } | undefined;
  const ceoUserId = biz?.owner_user_id ? String(biz.owner_user_id) : null;
  if (!ceoUserId) return;

  await tx
    .prepare(
      `INSERT INTO notifications
       (id, business_id, recipient_user_id, recipient_role, category, title, message, link_url, is_read)
       VALUES (?, ?, ?, 'ceo', ?, ?, ?, ?, 0)`
    )
    .run(
      newId('ntf'),
      params.businessId,
      ceoUserId,
      params.category || 'workforce',
      params.title,
      params.message,
      params.linkUrl || '/ceo'
    );
}
