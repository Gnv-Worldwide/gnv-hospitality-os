import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction, type DbClient } from '@/lib/db/client';
import { hashToken } from '@/lib/auth/crypto';
import { createPlatformMfaChallengeToken } from '@/lib/auth/totp';
import { acceptPlatformStaffInvitation } from '@/lib/domain/platform-staff';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rl = await checkRequestRateLimit(req, 'platform-invite-get', 30, 15 * 60_000, 'ip');
    if (!rl.allowed) {
      return NextResponse.json({ error: 'Too many requests. Please wait.' }, { status: 429 });
    }
    const rawToken = (req.nextUrl.searchParams.get('token') || '').trim();
    if (!rawToken) {
      return NextResponse.json({ error: 'Invitation token is required.' }, { status: 400 });
    }

    const db = await getDb();
    const lookup = async (exec: DbClient) =>
      exec
        .prepare(
          `SELECT i.id, i.email, i.full_name, i.department, i.job_title, i.status, i.expires_at,
                  r.slug AS role_slug, r.name AS role_name, r.hierarchy_level
           FROM platform_staff_invitations i
           JOIN platform_roles r ON r.id = i.role_id
           WHERE i.token_hash = ? LIMIT 1`
        )
        .get(hashToken(rawToken)) as Promise<Record<string, unknown> | undefined>;

    const row =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction('platform_invite_lookup', lookup)
        : await lookup(db);

    if (!row) {
      return NextResponse.json({ error: 'Invitation not found.' }, { status: 404 });
    }

    const expired = new Date(String(row.expires_at)).getTime() <= Date.now();
    return NextResponse.json({
      invitation: {
        email: row.email,
        fullName: row.full_name,
        roleSlug: row.role_slug,
        roleName: row.role_name,
        hierarchyLevel: row.hierarchy_level,
        department: row.department,
        jobTitle: row.job_title,
        status: expired && row.status === 'pending' ? 'expired' : row.status,
        expiresAt: row.expires_at,
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rl = await checkRequestRateLimit(req, 'platform-invite-post', 15, 15 * 60_000, 'ip');
    if (!rl.allowed) {
      return NextResponse.json({ error: 'Too many acceptance attempts. Please wait.' }, { status: 429 });
    }

    const body = await parseBoundedJson<{
      token?: string;
      password?: string;
      fullName?: string;
      phone?: string;
      verifyTotpCode?: string;
    }>(req, 16 * 1024);

    const created = await acceptPlatformStaffInvitation({
      rawToken: String(body.token || ''),
      password: String(body.password || ''),
      fullName: body.fullName ? String(body.fullName) : undefined,
      phone: body.phone ? String(body.phone) : undefined,
      verifyTotpCode: body.verifyTotpCode ? String(body.verifyTotpCode) : undefined,
    });

    const portalScope = created.hierarchyLevel === 2 ? 'super_admin' : 'gnv_staff';
    const mfaEnrollmentToken = body.verifyTotpCode
      ? null
      : createPlatformMfaChallengeToken(created.userId, portalScope, 15 * 60 * 1000, 'enroll_mfa');

    return NextResponse.json({ ok: true, staff: created, mfaEnrollmentToken, portalScope }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
