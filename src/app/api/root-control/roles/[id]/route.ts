import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_PERMISSIONS, runWithPlatformAdminContext } from '@/lib/auth/platform-rbac';
import { updatePlatformRole } from '@/lib/domain/platform-staff';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = await parseBoundedJson<{
      name?: string;
      description?: string;
      permissions?: unknown;
      isActive?: boolean;
    }>(req, 32 * 1024);

    const role = await runWithPlatformAdminContext(
      req,
      PLATFORM_PERMISSIONS.ROLES_MANAGE,
      ({ authority, tx }) =>
        updatePlatformRole(
          authority,
          id,
          {
            name: body.name,
            description: body.description,
            permissions: body.permissions,
            isActive: body.isActive,
          },
          tx
        )
    );
    return NextResponse.json({ ok: true, role });
  } catch (err) {
    return handleApiError(err);
  }
}
