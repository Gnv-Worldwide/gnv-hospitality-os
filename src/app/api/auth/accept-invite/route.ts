import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { hashToken } from '@/lib/auth/crypto';
import { createUserSession, SESSION_COOKIE_NAME, sessionCookieOptions } from '@/lib/auth/session';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';
import { acceptEmployeeInvitation, lookupEmployeeInvitationByTokenHash } from '@/lib/domain/workforce';
import { checkRequestRateLimit, getClientIpForAudit } from '@/lib/utils/rate-limit';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rl = await checkRequestRateLimit(req, 'accept-invite-get', 30, 15 * 60_000, 'ip');
    if (!rl.allowed) {
      return NextResponse.json({ error: 'Too many requests. Please try again later.' }, { status: 429 });
    }
    const rawToken = (req.nextUrl.searchParams.get('token') || '').trim();
    if (!rawToken) {
      return NextResponse.json({ error: 'Invitation token is required.' }, { status: 400 });
    }
    const db = await getDb();
    const row = await lookupEmployeeInvitationByTokenHash(db, hashToken(rawToken));

    if (!row) {
      return NextResponse.json({ error: 'Invitation not found.' }, { status: 404 });
    }
    const expired = new Date(String(row.expires_at)).getTime() <= Date.now();
    const effectiveStatus = expired && row.status === 'pending' ? 'expired' : String(row.status);
    const isPending = effectiveStatus === 'pending';
    return NextResponse.json({
      invitation: {
        email: isPending ? row.email : '',
        fullName: isPending ? row.full_name : '',
        role: row.role,
        status: effectiveStatus,
        expiresAt: row.expires_at,
        businessName: row.business_name,
        branchName: row.branch_name,
        departmentName: row.department_name || null,
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rl = await checkRequestRateLimit(req, 'accept-invite-post', 15, 15 * 60_000, 'ip');
    if (!rl.allowed) {
      return NextResponse.json({ error: 'Too many acceptance attempts. Please wait.' }, { status: 429 });
    }
    const body = await parseBoundedJson<{
      token?: string;
      password?: string;
      fullName?: string;
      phone?: string;
    }>(req, 16 * 1024);

    const created = await acceptEmployeeInvitation({
      rawToken: String(body.token || ''),
      password: String(body.password || ''),
      fullName: body.fullName ? String(body.fullName) : undefined,
      phone: body.phone ? String(body.phone) : undefined,
    });

    const session = await createUserSession({
      userId: created.userId,
      businessId: created.businessId,
      branchId: created.branchId,
      deviceInfo: req.headers.get('user-agent') || '',
      ipAddress: getClientIpForAudit(req),
    });

    const redirectTo = resolveAuthorizedPortalPath({ portalType: 'staff', role: created.role });
    const res = NextResponse.json({
      ok: true,
      employeeId: created.employeeId,
      email: created.email,
      role: created.role,
      redirectTo,
    });
    res.cookies.set(SESSION_COOKIE_NAME, session.signedCookie, sessionCookieOptions(req));
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
