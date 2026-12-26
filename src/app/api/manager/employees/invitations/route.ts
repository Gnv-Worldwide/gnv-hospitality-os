import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso, withTenantTransaction } from '@/lib/db/client';
import {
  assertTrustedPermission,
  assertCallerCanAssignAuthority,
  resolveScopedBranchAndDepartment,
  validateDelegatedBranchIds,
  validateRequestedPermissions,
  validateRequestedRole,
} from '@/lib/auth/employee-authority';
import {
  applyPermissionOverrides,
  isCompanyWideManagementRole,
  parsePermissionOverrides,
  PERMISSIONS,
} from '@/lib/auth/permissions';
import {
  AuthError,
  AuthSession,
  buildSqlBranchFilter,
  getTrustedEmployeeAuthority,
  isBranchAuthorized,
  requireManagementSession,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { createEmployeeInvitation, resendEmployeeInvitation } from '@/lib/domain/workforce';
import { handleApiError, parseBoundedJson, safeJsonParse } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const result = await withTenantTransaction(session.businessId, async (tx) => {
      const caller = await getTrustedEmployeeAuthority(tx, session.userId, session.businessId);
      assertTrustedPermission(caller, PERMISSIONS.STAFF_MANAGE);

      const callerSession: AuthSession = {
        ...session,
        branchId: caller.branchId,
        delegatedBranchIds: caller.delegatedBranchIds,
        role: caller.role,
        permissions: caller.permissions,
      };
      const { searchParams } = new URL(req.url);
      const branchScope = await resolveScopedBranchFilter(
        callerSession,
        searchParams.get('branchId')?.trim() || null,
        'list employee invitations',
        { allowCentralAccounting: false, tx }
      );
      const fB = buildSqlBranchFilter('i.branch_id', branchScope);

      const rows = (await tx
        .prepare(
          `SELECT i.id, i.business_id, i.branch_id, i.department_id, i.delegated_branches_json,
                  i.email, i.full_name, i.phone, i.role, i.permissions_json, i.permission_overrides_json,
                  i.status, i.invited_by_user_id, i.invited_by_name, i.expires_at, i.accepted_at, i.revoked_at, i.created_at,
                  b.name AS branch_name, d.name AS department_name
           FROM employee_invitations i
           JOIN branches b ON b.id = i.branch_id
           LEFT JOIN departments d ON d.id = i.department_id
           WHERE i.business_id = ? ${fB.clause}
           ORDER BY i.created_at DESC LIMIT 100`
        )
        .all(session.businessId, ...fB.args)) as Array<Record<string, unknown>>;

      return {
        invitations: rows.map((r) => ({
          ...r,
          permissions: safeJsonParse<string[]>(r.permissions_json, []),
          delegatedBranchIds: safeJsonParse<string[]>(r.delegated_branches_json, []),
          permissionOverrides: parsePermissionOverrides(r.permission_overrides_json),
        })),
      };
    });

    return NextResponse.json(result);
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
    assertTrustedPermission(caller, PERMISSIONS.INVITE_EMPLOYEE);

    const body = await parseBoundedJson(req, 32 * 1024);
    const role = validateRequestedRole(body.role || 'waiter');
    const branchId = String(body.branchId || caller.branchId || '').trim();
    const departmentId = body.departmentId ? String(body.departmentId).trim() : null;
    if (!branchId) {
      return NextResponse.json({ error: 'Branch is required for employee invitations.' }, { status: 400 });
    }
    if (departmentId) {
      assertTrustedPermission(caller, PERMISSIONS.ASSIGN_EMPLOYEE_DEPARTMENT);
    }

    const permissions = validateRequestedPermissions(body.permissions, role);
    const permissionOverrides = parsePermissionOverrides(body.permissionOverrides);
    const effective = applyPermissionOverrides(permissions, permissionOverrides);
    assertCallerCanAssignAuthority(caller, role, effective);

    let delegatedBranchIds: string[] = [];

    await withTenantTransaction(session.businessId, async (tx) => {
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
      delegatedBranchIds = delegated;
    });

    const result = await createEmployeeInvitation({
      session,
      caller,
      email: String(body.email || ''),
      fullName: String(body.fullName || ''),
      phone: String(body.phone || ''),
      role,
      branchId,
      departmentId,
      delegatedBranchIds,
      permissions,
      permissionOverrides,
      originUrl: req.nextUrl.origin,
    });

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const db = await getDb();
    const caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);
    assertTrustedPermission(caller, PERMISSIONS.STAFF_MANAGE);
    assertTrustedPermission(caller, PERMISSIONS.INVITE_EMPLOYEE);

    const { searchParams } = new URL(req.url);
    let invitationId = (searchParams.get('id') || '').trim();
    if (!invitationId) {
      const body = await parseBoundedJson<{ id?: string }>(req, 8 * 1024).catch(() => ({ id: '' }));
      invitationId = String(body.id || '').trim();
    }
    if (!invitationId) {
      return NextResponse.json({ error: 'Invitation ID is required.' }, { status: 400 });
    }

    const now = nowIso();
    await withTenantTransaction(session.businessId, async (tx) => {
      const inv = (await tx
        .prepare(`SELECT id, business_id, branch_id, email, status FROM employee_invitations WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(invitationId, session.businessId)) as
        | { id: string; business_id: string; branch_id: string; email: string; status: string }
        | undefined;
      if (!inv) {
        throw new AuthError('Invitation not found', 404, 'INVITE_NOT_FOUND');
      }
      if (!isCompanyWideManagementRole(caller) && !isBranchAuthorized(caller, inv.branch_id)) {
        throw new AuthError('Cannot revoke invitations outside your authorized branch scope.', 403, 'FORBIDDEN_BRANCH');
      }
      if (inv.status !== 'pending') {
        throw new AuthError(`Invitation is already ${inv.status}`, 409, 'INVITE_INACTIVE');
      }

      await tx
        .prepare(
          `UPDATE employee_invitations
           SET status = 'revoked', revoked_at = ?, revoked_by_user_id = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(now, caller.userId, invitationId, session.businessId);

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: inv.branch_id,
        actorUserId: caller.userId,
        actorName: session.fullName,
        action: 'employee_invitation_revoked',
        entityType: 'employee_invitation',
        entityId: invitationId,
        newValue: { email: inv.email },
      });
    });

    return NextResponse.json({ ok: true });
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
    assertTrustedPermission(caller, PERMISSIONS.INVITE_EMPLOYEE);

    const body = await parseBoundedJson<{ id?: string }>(req, 8 * 1024);
    const invitationId = String(body.id || '').trim();
    if (!invitationId) {
      return NextResponse.json({ error: 'Invitation ID is required.' }, { status: 400 });
    }

    const result = await resendEmployeeInvitation({
      session,
      caller,
      invitationId,
      originUrl: req.nextUrl.origin,
      checkBranchAccess: (branchId: string) => {
        if (!isCompanyWideManagementRole(caller) && !isBranchAuthorized(caller, branchId)) {
          throw new AuthError('Cannot resend invitations outside your authorized branch scope.', 403, 'FORBIDDEN_BRANCH');
        }
      },
    });

    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
