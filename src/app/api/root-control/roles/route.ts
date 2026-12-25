import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_PERMISSIONS, runWithPlatformAdminContext } from '@/lib/auth/platform-rbac';
import { createPlatformRole, listPlatformRoles } from '@/lib/domain/platform-staff';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const roles = await runWithPlatformAdminContext(
      req,
      PLATFORM_PERMISSIONS.ROLES_MANAGE,
      ({ authority, tx }) => listPlatformRoles(tx, authority)
    );
    return NextResponse.json({ roles });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await parseBoundedJson<{
      slug?: string;
      name?: string;
      description?: string;
      permissions?: unknown;
      hierarchyLevel?: number;
    }>(req, 32 * 1024);

    const created = await runWithPlatformAdminContext(
      req,
      PLATFORM_PERMISSIONS.ROLES_MANAGE,
      ({ authority, tx }) =>
        createPlatformRole(
          authority,
          {
            slug: String(body.slug || ''),
            name: String(body.name || ''),
            description: body.description ? String(body.description) : undefined,
            permissions: body.permissions,
            hierarchyLevel: body.hierarchyLevel,
          },
          tx
        )
    );
    return NextResponse.json({ ok: true, role: created }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
