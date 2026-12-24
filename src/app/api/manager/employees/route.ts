import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withTenantTransaction, type DbClient } from '@/lib/db/client';
import { hashPasswordAsync, validateNewPasswordPolicy } from '@/lib/auth/crypto';
import {
  getStaffRoleRank,
  isCompanyWideManagementRole,
  isValidStaffRole,
  normalizeAndValidatePermissions,
  Permission,
  PERMISSIONS,
  ROLE_DEFAULT_PERMISSIONS,
  StaffRole,
} from '@/lib/auth/permissions';
import {
  assertBranchAccessOrAlert,
  assertSameBusinessOrAlert,
  AuthError,
  AuthSession,
  buildSqlBranchFilter,
  getTrustedEmployeeAuthority,
  isBranchAuthorized,
  requireManagementSession,
  requireSession,
  resolveScopedBranchFilter,
  revokeAllSessionsForUser,
  TrustedEmployeeAuthority,
} from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { assertSubscriptionAccess, assertTransactionalQuota } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson, safeJsonParse } from '@/lib/utils/format';

const RESERVED_PLATFORM_ROLES = new Set(['super_admin', 'platform_admin', 'root']);
const VALID_EMPLOYEE_STATUSES = new Set(['active', 'suspended', 'terminated', 'archived']);

function assertTrustedPermission(caller: TrustedEmployeeAuthority, permission: Permission): void {
  if (caller.isCeo) return;
  if (!caller.permissionsSet.has(permission)) {
    throw new AuthError(`Missing required permission: ${permission}`, 403, 'FORBIDDEN_PERMISSION');
  }
}

function validateRequestedRole(rawRole: unknown): StaffRole {
  const normalized = typeof rawRole === 'string' ? rawRole.trim() : '';
  if (RESERVED_PLATFORM_ROLES.has(normalized.toLowerCase())) {
    throw new AuthError('Platform administrator roles cannot be assigned by tenant users', 403, 'FORBIDDEN_ROLE_ESCALATION');
  }
  if (!isValidStaffRole(normalized)) {
    throw new AuthError('Invalid employee role specified', 400, 'INVALID_ROLE');
  }
  return normalized;
}

function validateRequestedPermissions(rawPermissions: unknown, roleForDefault: StaffRole): Permission[] {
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

function assertCallerCanAssignAuthority(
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

async function validateDelegatedBranchIds(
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

async function resolveScopedBranchAndDepartment(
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
      throw new AuthError('Selected department does not belong to the specified branch', 400, 'INVALID_DEPARTMENT_BRANCH');
    }
  }
}

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const db = await getDb();
    const caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);
    const { searchParams } = new URL(req.url);
    const requestedBranchId = searchParams.get('branchId')?.trim() || null;
    const callerSession: AuthSession = {
      ...session,
      branchId: caller.branchId,
      delegatedBranchIds: caller.delegatedBranchIds,
      role: caller.role,
      permissions: caller.permissions,
    };
    const branchFilter = await resolveScopedBranchFilter(
      callerSession,
      requestedBranchId,
      'view business employees',
      { allowCentralAccounting: false }
    );
    const branchWhere = buildSqlBranchFilter('e.branch_id', branchFilter);

    const employees = (await db
      .prepare(
        `SELECT e.*, u.email, u.phone, u.full_name, u.portal_type, u.is_active AS user_active,
                b.name AS branch_name, b.code AS branch_code, b.status AS branch_status,
                d.name AS department_name, d.type AS department_type
         FROM employees e
         JOIN users u ON u.id = e.user_id
         JOIN branches b ON b.id = e.branch_id
         LEFT JOIN departments d ON d.id = e.department_id
         WHERE e.business_id = ? ${branchWhere.clause}
         ORDER BY e.hired_at DESC`
      )
      .all(session.businessId, ...branchWhere.args)) as Array<Record<string, unknown>>;

    return NextResponse.json({
      employees: employees.map((e) => ({
        ...e,
        permissions: safeJsonParse<string[]>(e.permissions_json, []),
        delegatedBranchIds: safeJsonParse<string[]>(e.delegated_branches_json, []),
      })),
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const db = await getDb();
    const caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);
    assertTrustedPermission(caller, PERMISSIONS.STAFF_MANAGE);

    const body = await parseBoundedJson(req, 32 * 1024);
    const fullName = String(body.fullName || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim();
    const passwordCheck = validateNewPasswordPolicy(body.password);
    const rawRole = body.role === undefined || body.role === null || body.role === '' ? 'waiter' : body.role;
    const role = validateRequestedRole(rawRole);
    const branchId = String(body.branchId || caller.branchId || '').trim();
    const departmentId = body.departmentId ? String(body.departmentId).trim() : null;

    if (!fullName || !email || email.length > 254 || !branchId) {
      return NextResponse.json(
        { error: 'Full name, unique email, password (6–128 chars), and branch are required.' },
        { status: 400 }
      );
    }
    if (!passwordCheck.valid) {
      return NextResponse.json({ error: passwordCheck.error }, { status: 400 });
    }

    const permissions = validateRequestedPermissions(body.permissions, role);
    assertCallerCanAssignAuthority(caller, role, permissions);

    await resolveScopedBranchAndDepartment(db, session, caller, branchId, departmentId);
    const delegatedBranchIds = await validateDelegatedBranchIds(
      db,
      session.businessId,
      caller,
      body.delegatedBranchIds,
      branchId
    );
    const delegatedBranchesJson = JSON.stringify(delegatedBranchIds);

    const existing = await db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(email);
    if (existing) {
      return NextResponse.json(
        { error: 'An account with this email already exists. Every employee must have a unique individual login.' },
        { status: 409 }
      );
    }

    const portalType = 'staff';
    const userId = newId('usr');
    const employeeId = newId('emp');
    const employeeCode = String(body.employeeCode || `EMP-${Math.floor(1000 + Math.random() * 9000)}`);
    const passwordHash = await hashPasswordAsync(passwordCheck.password);

    await withTenantTransaction(session.businessId, async (tx) => {
      await assertTransactionalQuota(tx, session.businessId, { checkStaffLimit: true });
      await tx
        .prepare(
          `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(userId, email, phone, passwordHash, fullName, portalType);

      await tx
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json, delegated_branches_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          employeeId,
          userId,
          session.businessId,
          branchId,
          departmentId,
          role,
          employeeCode,
          JSON.stringify(permissions),
          delegatedBranchesJson
        );

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId,
        departmentId,
        actorUserId: caller.userId,
        actorName: session.fullName,
        action: 'employee_created',
        entityType: 'employee',
        entityId: employeeId,
        newValue: {
          fullName,
          email,
          role,
          branchId,
          delegatedBranchIds,
          departmentId,
          employeeCode,
          permissionsCount: permissions.length,
        },
      });
    });

    return NextResponse.json({ id: employeeId, userId, email, fullName, role, departmentId }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const db = await getDb();
    const caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);
    assertTrustedPermission(caller, PERMISSIONS.STAFF_MANAGE);

    const body = await parseBoundedJson(req, 32 * 1024);
    const employeeId = String(body.id || '').trim();
    if (!employeeId) {
      return NextResponse.json({ error: 'Employee ID is required' }, { status: 400 });
    }

    const existing = (await db
      .prepare(
        `SELECT e.*, u.portal_type AS target_portal_type
         FROM employees e
         JOIN users u ON u.id = e.user_id
         WHERE e.id = ?`
      )
      .get(employeeId)) as Record<string, unknown> | undefined;

    if (!existing) {
      return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
    }

    if (String(existing.business_id) !== session.businessId) {
      await assertSameBusinessOrAlert(
        session,
        String(existing.business_id),
        `manage employee ${employeeId}`
      );
    }

    // Prevent self-modification of role, permissions, branch, delegations, or active status.
    const isSelf = String(existing.id) === caller.employeeId || String(existing.user_id) === caller.userId;
    if (
      isSelf &&
      (body.role !== undefined ||
        body.permissions !== undefined ||
        body.status !== undefined ||
        body.branchId !== undefined ||
        body.delegatedBranchIds !== undefined)
    ) {
      throw new AuthError(
        'You cannot modify your own role, permissions, branch, delegations, or status',
        403,
        'FORBIDDEN_SELF_MODIFICATION'
      );
    }

    // Branch managers may only modify employees assigned to their own authorized branch(es).
    if (!isCompanyWideManagementRole(caller)) {
      if (!isBranchAuthorized(caller, String(existing.branch_id))) {
        throw new AuthError(
          'Branch managers can only manage employees within their assigned branch(es)',
          403,
          'FORBIDDEN_BRANCH'
        );
      }
    }

    // Verify caller holds authority over the existing target employee record.
    const targetCurrentRoleRaw = String(existing.role || '');
    const targetCurrentPortalType = String(existing.target_portal_type || '');
    const targetCurrentPermissions = safeJsonParse<string[]>(existing.permissions_json, []);

    if ((targetCurrentRoleRaw === 'ceo' || targetCurrentPortalType === 'ceo') && !caller.isCeo) {
      throw new AuthError('Only the business CEO can modify a CEO account', 403, 'FORBIDDEN_ROLE_ESCALATION');
    }

    if (!caller.isCeo) {
      if (isValidStaffRole(targetCurrentRoleRaw) && getStaffRoleRank(targetCurrentRoleRaw) >= getStaffRoleRank(caller.role)) {
        throw new AuthError(
          'You cannot modify an employee with equal or higher authority than your own',
          403,
          'FORBIDDEN_ROLE_ESCALATION'
        );
      }
      if (targetCurrentPermissions.some((p) => !caller.permissionsSet.has(p as Permission))) {
        throw new AuthError(
          'You cannot modify an employee holding permissions outside your own authority',
          403,
          'FORBIDDEN_PERMISSION_ESCALATION'
        );
      }
    }

    // Validate requested role, permissions, status, branch, and department.
    const nextRole =
      body.role !== undefined ? validateRequestedRole(body.role) : validateRequestedRole(targetCurrentRoleRaw);
    const roleChanged = nextRole !== targetCurrentRoleRaw;

    let nextPermissions: Permission[];
    if (body.permissions !== undefined) {
      nextPermissions = validateRequestedPermissions(body.permissions, nextRole);
    } else if (roleChanged) {
      nextPermissions = [...ROLE_DEFAULT_PERMISSIONS[nextRole]];
    } else {
      const { valid } = normalizeAndValidatePermissions(targetCurrentPermissions);
      nextPermissions = valid;
    }

    assertCallerCanAssignAuthority(caller, nextRole, nextPermissions, {
      allowExistingCeoRetained: targetCurrentRoleRaw === 'ceo' && nextRole === 'ceo',
    });

    const nextStatus = body.status !== undefined ? String(body.status).trim() : String(existing.status || 'active');
    if (!VALID_EMPLOYEE_STATUSES.has(nextStatus)) {
      return NextResponse.json({ error: 'Invalid employee status' }, { status: 400 });
    }

    const nextBranchId = body.branchId !== undefined && body.branchId !== null ? String(body.branchId).trim() : String(existing.branch_id);
    if (!nextBranchId) {
      return NextResponse.json({ error: 'Branch ID cannot be empty' }, { status: 400 });
    }

    const nextDepartmentId =
      body.departmentId !== undefined
        ? body.departmentId
          ? String(body.departmentId).trim()
          : null
        : existing.department_id
          ? String(existing.department_id)
          : null;

    const branchChanged = nextBranchId !== String(existing.branch_id);
    await resolveScopedBranchAndDepartment(db, session, caller, nextBranchId, nextDepartmentId, {
      allowClosedBranch: !branchChanged && nextStatus !== 'active',
    });

    const existingDelegated = safeJsonParse<string[]>(existing.delegated_branches_json, []);
    const nextDelegated =
      body.delegatedBranchIds !== undefined
        ? await validateDelegatedBranchIds(db, session.businessId, caller, body.delegatedBranchIds, nextBranchId)
        : existingDelegated.filter((b) => b !== nextBranchId);
    const nextDelegatedJson = JSON.stringify(nextDelegated);
    const delegatedChanged = nextDelegatedJson !== JSON.stringify(existingDelegated);

    const nextPermissionsJson = JSON.stringify(nextPermissions);
    const permissionsChanged = nextPermissionsJson !== String(existing.permissions_json || '[]');
    const shouldRevokeSessions =
      roleChanged ||
      permissionsChanged ||
      branchChanged ||
      delegatedChanged ||
      nextStatus === 'suspended' ||
      nextStatus === 'terminated' ||
      nextStatus === 'archived';
    const nextPortalType = nextRole === 'ceo' && targetCurrentPortalType === 'ceo' ? 'ceo' : 'staff';
    const now = nowIso();
    const isReactivation = nextStatus === 'active' && String(existing.status) !== 'active';

    await withTenantTransaction(session.businessId, async (tx) => {
      const bizOwner = (await tx
        .prepare(`SELECT owner_user_id FROM businesses WHERE id = ?`)
        .get(session.businessId)) as { owner_user_id: string | null } | undefined;
      if (bizOwner?.owner_user_id && String(bizOwner.owner_user_id) === String(existing.user_id)) {
        if (nextRole !== 'ceo' || nextStatus !== 'active') {
          throw new AuthError(
            'The verified business owner account cannot be demoted, suspended, terminated, or archived.',
            403,
            'FORBIDDEN_ROLE_ESCALATION'
          );
        }
      }

      if (branchChanged) {
        await assertBranchOperational(tx, session.businessId, nextBranchId, 'employee transfer', {
          allowTemporarilyClosed: true,
        });
      }

      await assertTransactionalQuota(tx, session.businessId, { checkStaffLimit: isReactivation });

      await tx
        .prepare(
          `UPDATE employees SET
             branch_id = ?,
             delegated_branches_json = ?,
             department_id = ?,
             role = ?,
             permissions_json = ?,
             status = ?,
             archived_at = ?,
             archived_by_user_id = ?,
             updated_at = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(
          nextBranchId,
          nextDelegatedJson,
          nextDepartmentId,
          nextRole,
          nextPermissionsJson,
          nextStatus,
          nextStatus === 'archived'
            ? existing.archived_at
              ? String(existing.archived_at)
              : now
            : nextStatus === 'active'
              ? null
              : existing.archived_at ?? null,
          nextStatus === 'archived'
            ? caller.userId
            : nextStatus === 'active'
              ? null
              : existing.archived_by_user_id ?? null,
          now,
          employeeId,
          session.businessId
        );

      if (nextRole === 'rider' || targetCurrentRoleRaw === 'rider') {
        const riderAccountStatus = nextStatus === 'active' ? 'active' : 'suspended';
        await tx
          .prepare(
            `UPDATE riders
             SET branch_id = ?,
                 account_status = ?,
                 availability_status = CASE WHEN ? = 'active' THEN availability_status ELSE 'offline' END,
                 updated_at = ?
             WHERE business_id = ? AND user_id = ?`
          )
          .run(nextBranchId, riderAccountStatus, riderAccountStatus, now, session.businessId, String(existing.user_id));
      }

      const statusChanged = nextStatus !== String(existing.status || 'active');
      if (
        targetCurrentPortalType === 'staff' &&
        String(existing.user_id) !== String(bizOwner?.owner_user_id || '') &&
        (statusChanged || body.status !== undefined)
      ) {
        const nextUserIsActive = nextStatus === 'active' ? 1 : 0;
        await tx
          .prepare(`UPDATE users SET is_active = ?, updated_at = ? WHERE id = ? AND portal_type = 'staff'`)
          .run(nextUserIsActive, now, String(existing.user_id));
      }

      if (roleChanged && (targetCurrentPortalType === 'staff' || targetCurrentPortalType === 'ceo')) {
        await tx
          .prepare(`UPDATE users SET portal_type = ? WHERE id = ? AND portal_type IN ('staff', 'ceo')`)
          .run(nextPortalType, String(existing.user_id));
      }

      if (shouldRevokeSessions) {
        await revokeAllSessionsForUser(tx, String(existing.user_id));
      }

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: nextBranchId,
        departmentId: nextDepartmentId,
        actorUserId: caller.userId,
        actorName: session.fullName,
        action: branchChanged || delegatedChanged ? 'employee_branch_transferred' : 'employee_updated',
        entityType: 'employee',
        entityId: employeeId,
        previousValue: {
          branchId: existing.branch_id,
          delegatedBranchIds: existingDelegated,
          departmentId: existing.department_id,
          role: existing.role,
          status: existing.status,
        },
        newValue: {
          branchId: nextBranchId,
          delegatedBranchIds: nextDelegated,
          departmentId: nextDepartmentId,
          role: nextRole,
          status: nextStatus,
          permissionsCount: nextPermissions.length,
          sessionsRevoked: shouldRevokeSessions,
          ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim() } : {}),
        },
      });
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
