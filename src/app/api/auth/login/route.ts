import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { verifyPassword } from '@/lib/auth/crypto';
import { createUserSession, SESSION_COOKIE_NAME, sessionCookieOptions } from '@/lib/auth/session';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'unknown';
    if (!(await checkRequestRateLimit(req, 'login', 30, 60_000)).allowed) {
      return NextResponse.json({ error: 'Too many login attempts. Please wait a minute.' }, { status: 429 });
    }

    const body = await req.json();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const expectedPortal = body.portal as 'customer' | 'staff' | undefined;

    if (!email || !password) {
      return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
    }

    const db = await getDb();
    const user = (await db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.password_hash, u.portal_type, u.platform_role, u.email_verified, u.is_active,
                e.business_id, e.branch_id, e.department_id, e.role, e.status AS emp_status,
                d.type AS department_type, d.name AS department_name,
                rd.id AS rider_id, rd.rider_type, rd.business_id AS rider_business_id, rd.branch_id AS rider_branch_id, rd.account_status AS rider_status
         FROM users u
         LEFT JOIN employees e ON e.user_id = u.id
         LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN riders rd ON rd.user_id = u.id
         WHERE LOWER(u.email) = ?`
      )
      .get(email)) as Record<string, unknown> | undefined;

    if (!user || !verifyPassword(password, String(user.password_hash))) {
      if (!(await checkRequestRateLimit(req, `login-account:${email}`, 10, 15 * 60_000, 'global')).allowed) {
        return NextResponse.json({ error: 'Too many login attempts for this account. Please try again later.' }, { status: 429 });
      }
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 });
    }

    if (!user.is_active) {
      return NextResponse.json({ error: 'This user account has been deactivated' }, { status: 403 });
    }

    if (Number(user.email_verified ?? 1) === 0) {
      return NextResponse.json(
        {
          error: 'Please verify your email address with the 6-digit code before signing in.',
          code: 'EMAIL_NOT_VERIFIED',
          requiresEmailVerification: true,
          email: user.email,
        },
        { status: 403 }
      );
    }

    if ((user.portal_type === 'staff' || user.portal_type === 'ceo') && user.emp_status && user.emp_status !== 'active') {
      return NextResponse.json({ error: 'Your staff account is currently suspended. Contact management.' }, { status: 403 });
    }
    if (user.rider_id && user.rider_status !== 'active') {
      return NextResponse.json({ error: 'Your rider account is suspended or pending approval.' }, { status: 403 });
    }

    if (expectedPortal === 'staff' && user.portal_type === 'customer') {
      return NextResponse.json(
        { error: 'Customer accounts cannot sign in via the Staff Portal. Use Customer Login.' },
        { status: 403 }
      );
    }

    const session = await createUserSession({
      userId: String(user.id),
      businessId: user.business_id ? String(user.business_id) : user.rider_business_id ? String(user.rider_business_id) : null,
      branchId: user.branch_id ? String(user.branch_id) : user.rider_branch_id ? String(user.rider_branch_id) : null,
      deviceInfo: req.headers.get('user-agent') || '',
      ipAddress: ip,
    });

    const redirectTo =
      user.portal_type === 'platform_admin'
        ? '/super-admin'
        : user.role === 'rider' || user.rider_id
        ? '/rider'
        : user.portal_type === 'ceo' || user.role === 'manager' || user.role === 'branch_manager' || user.role === 'delivery_manager'
        ? '/manager'
        : user.role === 'accountant'
        ? '/accountant'
        : user.portal_type === 'staff'
        ? '/staff'
        : '/customer';

    const res = NextResponse.json({
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
        portalType: user.portal_type,
        platformRole: user.platform_role || null,
        role: user.role,
        businessId: user.business_id,
        branchId: user.branch_id,
        departmentId: user.department_id,
        departmentType: user.department_type,
        departmentName: user.department_name,
      },
      redirectTo,
    });

    res.cookies.set(SESSION_COOKIE_NAME, session.signedCookie, sessionCookieOptions(req));
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
