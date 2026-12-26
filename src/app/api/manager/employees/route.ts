import { NextRequest, NextResponse } from 'next/server';
import { newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { hashPasswordAsync, validateNewPasswordPolicy } from '@/lib/auth/crypto';
import {
  assertTrustedPermission,
  assertCallerCanAssignAuthority,
  notifyCeoWorkforceEvent,
  resolveScopedBranchAndDepartment,
  validateDelegatedBranchIds,
  validateRequestedPermissions,
  validateRequestedRole,
} from '@/lib/auth/employee-authority';
import {
  applyPermissionOverrides,
  getStaffRoleRank,
  isCompanyWideManagementRole,
  isValidStaffRole,
  normalizeAndValidatePermissions,
  parsePermissionOverrides,
  Permission,
  PERMISSIONS,
  ROLE_DEFAULT_PERMISSIONS,
} from '@/lib/auth/permissions';
import {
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
} from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { isValidEmployeeEmail } from '@/lib/domain/workforce';
import {
  assertSubscriptionAccess,
  assertTransactionalQuota,
  getBusinessWorkforceSummary,
} from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson, safeJsonParse } from '@/lib/utils/format';

const VALID_EMPLOYEE_STATUSES = new Set(['active', 'suspended', 'terminated', 'archived']);

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const requestedBranchId = searchParams.get('branchId')?.trim() || null;

    const searchQ = (searchParams.get('search') || '').trim().toLowerCase();
    const roleFilter = (searchParams.get('role') || '').trim();
    const statusFilter = (searchParams.get('status') || '').trim();
    const deptFilter = (searchParams.get('departmentId') || '').trim();
    const pageRaw = Number(searchParams.get('page') || '0');
    const limitRaw = Number(searchParams.get('limit') || '0');

    const extraClauses: string[] = [];
    const extraArgs: unknown[] = [];
    if (roleFilter) {
      extraClauses.push('AND e.role = ?');
      extraArgs.push(roleFilter);
    }
    if (statusFilter) {
      extraClauses.push('AND e.status = ?');
      extraArgs.push(statusFilter);
    }
    if (deptFilter) {
      extraClauses.push('AND e.department_id = ?');
      extraArgs.push(deptFilter);
    }
    if (searchQ) {
      const pat = `%${searchQ}%`;
      extraClauses.push(
        'AND (LOWER(u.full_name) LIKE ? OR LOWER(u.email) LIKE ? OR LOWER(COALESCE(u.phone, \'\')) LIKE ? OR LOWER(e.employee_code) LIKE ?)'
      );
      extraArgs.push(pat, pat, pat, pat);
    }

    const responsePayload = await withTenantTransaction(session.businessId, async (tx) => {
      const caller = await getTrustedEmployeeAuthority(tx, session.userId, session.businessId);
      assertTrustedPermission(caller, PERMISSIONS.STAFF_MANAGE);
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
        { allowCentralAccounting: false, tx }
      );
      const branchWhere = buildSqlBranchFilter('e.branch_id', branchFilter);

      const employees = (await tx
        .prepare(
          `SELECT e.*, u.email, u.phone, u.full_name, u.portal_type, u.is_active AS user_active,
                  u.must_change_password, u.password_changed_at,
                  cu.full_name AS created_by_name, cu.email AS created_by_email,
                  b.name AS branch_name, b.code AS branch_code, b.status AS branch_status,
                  d.name AS department_name, d.type AS department_type
           FROM employees e
           JOIN users u ON u.id = e.user_id
           LEFT JOIN users cu ON cu.id = e.created_by_user_id
           JOIN branches b ON b.id = e.branch_id
           LEFT JOIN departments d ON d.id = e.department_id
           WHERE e.business_id = ? ${branchWhere.clause} ${extraClauses.join(' ')}
           ORDER BY e.hired_at DESC`
        )
        .all(session.businessId, ...branchWhere.args, ...extraArgs)) as Array<Record<string, unknown>>;

      const mapped = employees.map((e) => {
        const overrides = parsePermissionOverrides(e.permission_overrides_json);
        const basePerms = safeJsonParse<string[]>(e.permissions_json, []);
        return {
          ...e,
          permissions: basePerms,
          permissionOverrides: overrides,
          effectivePermissions:
            String(e.portal_type) === 'ceo' && String(e.role) === 'ceo'
              ? basePerms
              : applyPermissionOverrides(basePerms, overrides),
          delegatedBranchIds: safeJsonParse<string[]>(e.delegated_branches_json, []),
          mustChangePassword: Number(e.must_change_password ?? 0) === 1,
          passwordChangedAt: e.password_changed_at || null,
          activatedAt: e.activated_at || null,
          createdByUserId: e.created_by_user_id || null,
          createdByName: e.created_by_name || null,
          createdByEmail: e.created_by_email || null,
        };
      });

      const total = mapped.length;
      const usePagination = limitRaw > 0 && pageRaw > 0;
      const safeLimit = usePagination ? Math.min(100, Math.max(1, limitRaw)) : total || 1;
      const safePage = usePagination ? Math.max(1, pageRaw) : 1;
      const paginated = usePagination
        ? mapped.slice((safePage - 1) * safeLimit, safePage * safeLimit)
        : mapped;

      const workforceSummary = await getBusinessWorkforceSummary(tx, session.businessId);

      return {
        employees: paginated,
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        workforceSummary,
      };
    });

    return NextResponse.json(responsePayload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const body = await parseBoundedJson(req, 32 * 1024);

    const fullName = String(body.fullName || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim();
    const rawTemporaryPassword = body.temporaryPassword !== undefined ? body.temporaryPassword : body.password;
    const passwordCheck = validateNewPasswordPolicy(rawTemporaryPassword);
    const rawRole = body.role === undefined || body.role === null || body.role === '' ? 'waiter' : body.role;
    const role = validateRequestedRole(rawRole);
    const departmentId = body.departmentId ? String(body.departmentId).trim() : null;
    const permissions = validateRequestedPermissions(body.permissions, role);
    const permissionOverrides = parsePermissionOverrides(body.permissionOverrides);
    const effectiveRequestedPerms = applyPermissionOverrides(permissions, permissionOverrides);

    const preCheck = await withTenantTransaction(session.businessId, async (tx) => {
      const caller = await getTrustedEmployeeAuthority(tx, session.userId, session.businessId);
      assertTrustedPermission(caller, PERMISSIONS.STAFF_MANAGE);
      assertTrustedPermission(caller, PERMISSIONS.CREATE_EMPLOYEE);

      const branchId = String(body.branchId || caller.branchId || '').trim();
      if (!fullName || !isValidEmployeeEmail(email) || !branchId) {
        return {
          invalidError: 'Full name, valid unique email, password (6–128 chars), and branch are required.',
        } as const;
      }
      if (!passwordCheck.valid) {
        return { invalidError: passwordCheck.error } as const;
      }

      assertCallerCanAssignAuthority(caller, role, effectiveRequestedPerms);
      if (departmentId) {
        assertTrustedPermission(caller, PERMISSIONS.ASSIGN_EMPLOYEE_DEPARTMENT);
      }

      await resolveScopedBranchAndDepartment(tx, session, caller, branchId, departmentId);
      const delegated = await validateDelegatedBranchIds(
        tx,
        session.businessId,
        caller,
        body.delegatedBranchIds,
        branchId
      );
      if ((caller.branchId && branchId !== caller.branchId) || delegated.length > 0) {
        assertTrustedPermission(caller, PERMISSIONS.ASSIGN_EMPLOYEE_BRANCH);
      }

      return { caller, branchId, delegatedBranchIds: delegated } as const;
    });

    if ('invalidError' in preCheck) {
      return NextResponse.json({ error: preCheck.invalidError }, { status: 400 });
    }
    if (!passwordCheck.valid) {
      return NextResponse.json({ error: passwordCheck.error }, { status: 400 });
    }

    const { caller, branchId, delegatedBranchIds } = preCheck;
    const delegatedBranchesJson = JSON.stringify(delegatedBranchIds);

    const portalType = 'staff';
    const userId = newId('usr');
    const employeeId = newId('emp');
    const employeeCode = String(body.employeeCode || `EMP-${Math.floor(1000 + Math.random() * 9000)}-${newId('c').slice(-3).toUpperCase()}`);
    const passwordHash = await hashPasswordAsync(passwordCheck.password);
    const now = nowIso();

    await withTenantTransaction(session.businessId, async (tx) => {
      await assertTransactionalQuota(tx, session.businessId, { checkStaffLimit: true });

      const existing = await tx.prepare(`SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1`).get(email);
      if (existing) {
        throw new AuthError(
          'An account with this email already exists. Every employee must have a unique individual login.',
          409,
          'DUPLICATE_EMAIL'
        );
      }

      await tx
        .prepare(
          `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, email_verified_at, must_change_password)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, 1)`
        )
        .run(userId, email, phone, passwordHash, fullName, portalType, now);

      await tx
        .prepare(
          `INSERT INTO employees
           (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json, permission_overrides_json, delegated_branches_json, created_by_user_id, activated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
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
          JSON.stringify(permissionOverrides),
          delegatedBranchesJson,
          caller.userId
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
          permissionsGranted: effectiveRequestedPerms,
          createdByUserId: caller.userId,
          actorRole: caller.role,
          recruitedByManager: !caller.isCeo,
          mustChangePassword: true,
        },
      });

      if (!caller.isCeo) {
        await notifyCeoWorkforceEvent(tx, {
          businessId: session.businessId,
          title: 'New Employee Created by Manager',
          message: `${session.fullName} created ${fullName} (${role}) with a mandatory temporary password. First-login password setup is pending.`,
          linkUrl: '/ceo',
        });
      }
    });

    return NextResponse.json(
      {
        id: employeeId,
        userId,
        email,
        fullName,
        role,
        branchId,
        departmentId,
        mustChangePassword: true,
        createdByUserId: caller.userId,
      },
      { status: 201 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const body = await parseBoundedJson(req, 32 * 1024);
    const employeeId = String(body.id || '').trim();
    if (!employeeId) {
      return NextResponse.json({ error: 'Employee ID is required' }, { status: 400 });
    }

    const now = nowIso();

    const patchOutcome = await withTenantTransaction(session.businessId, async (tx) => {
      const caller = await getTrustedEmployeeAuthority(tx, session.userId, session.businessId);
      assertTrustedPermission(caller, PERMISSIONS.STAFF_MANAGE);

      // Lock target employee row inside the single tenant transaction to serialize concurrent edits/reactivations
      const existing = (await tx
        .prepare(
          `SELECT e.*, u.portal_type AS target_portal_type, u.full_name AS target_full_name, u.phone AS target_phone
           FROM employees e
           JOIN users u ON u.id = e.user_id
           WHERE e.id = ?
           LIMIT 1${tx.dialect === 'postgres' ? ' FOR UPDATE OF e' : ''}`
        )
        .get(employeeId)) as Record<string, unknown> | undefined;

      if (!existing) {
        return { error: 'Employee not found', status: 404 as const };
      }

      if (String(existing.business_id) !== session.businessId) {
        await assertSameBusinessOrAlert(
          session,
          String(existing.business_id),
          `manage employee ${employeeId}`
        );
      }

      // Prevent self-modification of role, permissions, permission overrides, branch, department, delegations, or active status.
      const isSelf = String(existing.id) === caller.employeeId || String(existing.user_id) === caller.userId;
      if (
        isSelf &&
        (body.role !== undefined ||
          body.permissions !== undefined ||
          body.permissionOverrides !== undefined ||
          body.status !== undefined ||
          body.branchId !== undefined ||
          body.departmentId !== undefined ||
          body.delegatedBranchIds !== undefined)
      ) {
        throw new AuthError(
          'You cannot modify your own role, permissions, overrides, department, branch, delegations, or status',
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

      // Verify caller holds authority over the existing target employee record (including effective permission overrides).
      const targetCurrentRoleRaw = String(existing.role || '');
      const targetCurrentPortalType = String(existing.target_portal_type || '');
      const targetCurrentBasePerms = safeJsonParse<string[]>(existing.permissions_json, []);
      const targetCurrentOverrides = parsePermissionOverrides(existing.permission_overrides_json);
      const targetCurrentEffectivePermissions =
        targetCurrentRoleRaw === 'ceo' && targetCurrentPortalType === 'ceo'
          ? targetCurrentBasePerms
          : applyPermissionOverrides(targetCurrentBasePerms, targetCurrentOverrides);
      const targetCurrentPermissions = targetCurrentBasePerms;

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
        if (
          targetCurrentEffectivePermissions.includes(PERMISSIONS.BUSINESS_SETTINGS_MANAGE) ||
          targetCurrentEffectivePermissions.some((p) => !caller.permissionsSet.has(p as Permission))
        ) {
          throw new AuthError(
            'You cannot modify an employee holding effective permissions outside your own authority',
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
        return { error: 'Invalid employee status', status: 400 as const };
      }

      const nextBranchId = body.branchId !== undefined && body.branchId !== null ? String(body.branchId).trim() : String(existing.branch_id);
      if (!nextBranchId) {
        return { error: 'Branch ID cannot be empty', status: 400 as const };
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
      await resolveScopedBranchAndDepartment(tx, session, caller, nextBranchId, nextDepartmentId, {
        allowClosedBranch: !branchChanged && nextStatus !== 'active',
      });

      const existingDelegated = safeJsonParse<string[]>(existing.delegated_branches_json, []);
      const nextDelegated =
        body.delegatedBranchIds !== undefined
          ? await validateDelegatedBranchIds(tx, session.businessId, caller, body.delegatedBranchIds, nextBranchId)
          : existingDelegated.filter((b) => b !== nextBranchId);
      const nextDelegatedJson = JSON.stringify(nextDelegated);
      const delegatedChanged = nextDelegatedJson !== JSON.stringify(existingDelegated);

      const nextPermissionsJson = JSON.stringify(nextPermissions);
      const nextOverrides =
        body.permissionOverrides !== undefined
          ? parsePermissionOverrides(body.permissionOverrides)
          : parsePermissionOverrides(existing.permission_overrides_json);
      const effectiveAfterOverrides = applyPermissionOverrides(nextPermissions, nextOverrides);
      assertCallerCanAssignAuthority(caller, nextRole, effectiveAfterOverrides, {
        allowExistingCeoRetained: targetCurrentRoleRaw === 'ceo' && nextRole === 'ceo',
      });
      const nextOverridesJson = JSON.stringify(nextOverrides);
      const nextFullName =
        typeof body.fullName === 'string' && body.fullName.trim() ? body.fullName.trim() : null;
      const nextPhone =
        typeof body.phone === 'string' ? body.phone.trim() : null;

      const departmentChanged =
        nextDepartmentId !== (existing.department_id ? String(existing.department_id) : null);
      const statusChanged = nextStatus !== String(existing.status || 'active');
      const permissionsChanged =
        nextPermissionsJson !== String(existing.permissions_json || '[]') ||
        nextOverridesJson !== String(existing.permission_overrides_json || '{"grants":[],"revokes":[]}');
      const profileChanged =
        (nextFullName !== null && nextFullName !== String(existing.target_full_name || '')) ||
        (nextPhone !== null && nextPhone !== String(existing.target_phone || ''));

      if (branchChanged || delegatedChanged) {
        assertTrustedPermission(caller, PERMISSIONS.ASSIGN_EMPLOYEE_BRANCH);
      }
      if (departmentChanged) {
        assertTrustedPermission(caller, PERMISSIONS.ASSIGN_EMPLOYEE_DEPARTMENT);
      }
      if (statusChanged) {
        if (nextStatus === 'suspended' || nextStatus === 'terminated') {
          assertTrustedPermission(caller, PERMISSIONS.SUSPEND_EMPLOYEE);
        } else if (nextStatus === 'active') {
          assertTrustedPermission(caller, PERMISSIONS.REACTIVATE_EMPLOYEE);
        } else if (nextStatus === 'archived') {
          assertTrustedPermission(caller, PERMISSIONS.ARCHIVE_EMPLOYEE);
        }
      }
      if (
        roleChanged ||
        permissionsChanged ||
        profileChanged ||
        (!branchChanged && !delegatedChanged && !departmentChanged && !statusChanged)
      ) {
        assertTrustedPermission(caller, PERMISSIONS.EDIT_EMPLOYEE);
      }

      const lockedEmp = existing;
      const lockedStatus = String(lockedEmp.status || 'active');
      const isReactivation = nextStatus === 'active' && lockedStatus !== 'active';
      const shouldRevokeSessions =
        roleChanged ||
        permissionsChanged ||
        branchChanged ||
        delegatedChanged ||
        nextStatus === 'suspended' ||
        nextStatus === 'terminated' ||
        nextStatus === 'archived';
      const nextPortalType = nextRole === 'ceo' && String(lockedEmp.target_portal_type || '') === 'ceo' ? 'ceo' : 'staff';

      const bizOwner = (await tx
        .prepare(
          `SELECT owner_user_id FROM businesses WHERE id = ? LIMIT 1${
            tx.dialect === 'postgres' ? ' FOR UPDATE' : ''
          }`
        )
        .get(session.businessId)) as { owner_user_id: string | null } | undefined;
      if (bizOwner?.owner_user_id && String(bizOwner.owner_user_id) === String(lockedEmp.user_id)) {
        if (nextRole !== 'ceo' || nextStatus !== 'active') {
          throw new AuthError(
            'The verified business owner account cannot be demoted, suspended, terminated, or archived.',
            403,
            'FORBIDDEN_ROLE_ESCALATION'
          );
        }
      }

      // Enforce last-verified-CEO invariant even when owner_user_id has not been backfilled
      if (
        String(lockedEmp.role) === 'ceo' &&
        String(lockedEmp.target_portal_type) === 'ceo' &&
        (nextRole !== 'ceo' || nextStatus !== 'active')
      ) {
        const remainingCeo = (await tx
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM employees e
             JOIN users u ON u.id = e.user_id
             WHERE e.business_id = ? AND e.role = 'ceo' AND u.portal_type = 'ceo' AND e.status = 'active' AND e.id != ?`
          )
          .get(session.businessId, employeeId)) as { cnt: number } | undefined;
        if (!remainingCeo || Number(remainingCeo.cnt || 0) === 0) {
          throw new AuthError(
            'The last active CEO account cannot be demoted, suspended, terminated, or archived. Use Ownership Transfer instead.',
            403,
            'LAST_CEO_PROTECTED'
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
             permission_overrides_json = ?,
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
          nextOverridesJson,
          nextStatus,
          nextStatus === 'archived'
            ? lockedEmp.archived_at
              ? String(lockedEmp.archived_at)
              : now
            : nextStatus === 'active'
              ? null
              : lockedEmp.archived_at ?? null,
          nextStatus === 'archived'
            ? caller.userId
            : nextStatus === 'active'
              ? null
              : lockedEmp.archived_by_user_id ?? null,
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
          .run(nextBranchId, riderAccountStatus, riderAccountStatus, now, session.businessId, String(lockedEmp.user_id));
      }

      if (nextStatus !== 'active') {
        await tx
          .prepare(
            `UPDATE branches
             SET manager_user_id = NULL, updated_at = ?
             WHERE business_id = ? AND manager_user_id = ?`
          )
          .run(now, session.businessId, String(lockedEmp.user_id));
      }

      if (
        String(lockedEmp.target_portal_type || '') === 'staff' &&
        String(lockedEmp.user_id) !== String(bizOwner?.owner_user_id || '') &&
        (statusChanged || body.status !== undefined)
      ) {
        const nextUserIsActive = nextStatus === 'active' ? 1 : 0;
        await tx
          .prepare(`UPDATE users SET is_active = ?, updated_at = ? WHERE id = ? AND portal_type = 'staff'`)
          .run(nextUserIsActive, now, String(lockedEmp.user_id));
      }

      if (nextFullName || nextPhone !== null) {
        await tx
          .prepare(
            `UPDATE users
             SET full_name = COALESCE(?, full_name),
                 phone = COALESCE(?, phone),
                 updated_at = ?
             WHERE id = ?`
          )
          .run(nextFullName, nextPhone, now, String(lockedEmp.user_id));
      }

      if (roleChanged && (targetCurrentPortalType === 'staff' || targetCurrentPortalType === 'ceo')) {
        await tx
          .prepare(`UPDATE users SET portal_type = ? WHERE id = ? AND portal_type IN ('staff', 'ceo')`)
          .run(nextPortalType, String(lockedEmp.user_id));
      }

      if (shouldRevokeSessions) {
        await revokeAllSessionsForUser(tx, String(lockedEmp.user_id));
      }

      const auditAction =
        statusChanged && nextStatus === 'suspended'
          ? 'employee_suspended'
          : statusChanged && nextStatus === 'archived'
            ? 'employee_archived'
            : statusChanged && nextStatus === 'terminated'
              ? 'employee_terminated'
              : statusChanged && nextStatus === 'active'
                ? 'employee_reactivated'
                : branchChanged || delegatedChanged
                  ? 'employee_branch_transferred'
                  : permissionsChanged
                    ? 'employee_permissions_updated'
                    : 'employee_updated';

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: nextBranchId,
        departmentId: nextDepartmentId,
        actorUserId: caller.userId,
        actorName: session.fullName,
        action: auditAction,
        entityType: 'employee',
        entityId: employeeId,
        previousValue: {
          branchId: lockedEmp.branch_id,
          delegatedBranchIds: existingDelegated,
          departmentId: lockedEmp.department_id,
          role: lockedEmp.role,
          status: lockedStatus,
        },
        newValue: {
          branchId: nextBranchId,
          delegatedBranchIds: nextDelegated,
          departmentId: nextDepartmentId,
          role: nextRole,
          status: nextStatus,
          permissionsCount: effectiveAfterOverrides.length,
          ...(permissionsChanged ? { permissionsGranted: effectiveAfterOverrides } : {}),
          actorRole: caller.role,
          sessionsRevoked: shouldRevokeSessions,
          ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim() } : {}),
        },
      });

      if (!caller.isCeo && (statusChanged || roleChanged || branchChanged || permissionsChanged)) {
        const targetLabel = nextFullName || String(lockedEmp.target_full_name || employeeId);
        await notifyCeoWorkforceEvent(tx, {
          businessId: session.businessId,
          title: `Workforce Update: ${auditAction.replace(/_/g, ' ')}`,
          message: `${session.fullName} updated ${targetLabel} (${nextRole}, status: ${nextStatus}).`,
          linkUrl: '/ceo',
        });
      }

      return { ok: true as const };
    });

    if ('error' in patchOutcome && patchOutcome.error) {
      return NextResponse.json({ error: patchOutcome.error }, { status: patchOutcome.status });
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
