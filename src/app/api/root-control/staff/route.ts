import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_PERMISSIONS, runWithPlatformAdminContext } from '@/lib/auth/platform-rbac';
import {
  createPlatformStaffAccount,
  invitePlatformStaff,
  listPlatformStaff,
} from '@/lib/domain/platform-staff';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const staff = await runWithPlatformAdminContext(
      req,
      PLATFORM_PERMISSIONS.STAFF_VIEW,
      ({ authority, tx }) => listPlatformStaff(tx, authority)
    );
    return NextResponse.json({ staff });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await parseBoundedJson<{
      mode?: 'direct' | 'invite';
      email?: string;
      fullName?: string;
      phone?: string;
      password?: string;
      roleSlugOrId?: string;
      department?: string;
      jobTitle?: string;
      supervisorUserId?: string | null;
      managingSuperAdminId?: string | null;
      permissionOverrides?: { grants?: unknown; revokes?: unknown };
      assignedBusinessIds?: string[];
      assignedBranchIds?: string[];
      requirePasswordChange?: boolean;
      ttlHours?: number;
    }>(req, 32 * 1024);

    const mode = body.mode === 'invite' ? 'invite' : 'direct';
    const requiredPerm = mode === 'invite' ? PLATFORM_PERMISSIONS.STAFF_INVITE : PLATFORM_PERMISSIONS.STAFF_MANAGE;

    if (mode === 'invite') {
      const invite = await runWithPlatformAdminContext(req, requiredPerm, ({ authority, tx }) =>
        invitePlatformStaff(
          authority,
          {
            email: String(body.email || ''),
            fullName: String(body.fullName || ''),
            phone: body.phone ? String(body.phone) : undefined,
            roleSlugOrId: String(body.roleSlugOrId || ''),
            department: body.department,
            jobTitle: body.jobTitle,
            supervisorUserId: body.supervisorUserId,
            managingSuperAdminId: body.managingSuperAdminId,
            permissionOverrides: body.permissionOverrides,
            assignedBusinessIds: body.assignedBusinessIds,
            assignedBranchIds: body.assignedBranchIds,
            ttlHours: body.ttlHours,
          },
          tx
        )
      );
      return NextResponse.json({ ok: true, mode: 'invite', invitation: invite }, { status: 201 });
    }

    const created = await runWithPlatformAdminContext(req, requiredPerm, ({ authority, tx }) =>
      createPlatformStaffAccount(
        authority,
        {
          email: String(body.email || ''),
          fullName: String(body.fullName || ''),
          phone: body.phone ? String(body.phone) : undefined,
          password: String(body.password || ''),
          roleSlugOrId: String(body.roleSlugOrId || ''),
          department: body.department,
          jobTitle: body.jobTitle,
          supervisorUserId: body.supervisorUserId,
          managingSuperAdminId: body.managingSuperAdminId,
          permissionOverrides: body.permissionOverrides,
          assignedBusinessIds: body.assignedBusinessIds,
          assignedBranchIds: body.assignedBranchIds,
          requirePasswordChange: body.requirePasswordChange,
        },
        tx
      )
    );
    return NextResponse.json({ ok: true, mode: 'direct', staff: created }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
