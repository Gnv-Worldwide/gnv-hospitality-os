import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso, withPlatformAdminTransaction, type DbClient } from '@/lib/db/client';
import { lookupLoginUserByEmailRpc } from '@/lib/auth/pg-auth-rpc';
import {
  MAX_VERIFY_PASSWORD_LENGTH,
  verifyDummyPasswordAsync,
  verifyPasswordAsync,
} from '@/lib/auth/crypto';
import { createUserSession, SESSION_COOKIE_NAME, sessionCookieOptions } from '@/lib/auth/session';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';
import {
  createPlatformMfaChallengeToken,
  verifyPlatformMfaFactor,
} from '@/lib/auth/totp';
import { recordAuditLog } from '@/lib/domain/audit';
import {
  checkRequestRateLimit,
  clearRateLimitBucket,
  getClientIpForAudit,
  peekRateLimit,
  recordRateLimitFailure,
} from '@/lib/utils/rate-limit';
import { DEFAULT_AUTH_MAX_BODY_BYTES, handleApiError, parseBoundedJson } from '@/lib/utils/format';

const LOGIN_IP_BURST_LIMIT = 30;
const LOGIN_IP_BURST_WINDOW_MS = 60_000;
const LOGIN_IP_ACCT_FAIL_LIMIT = 5;
const LOGIN_GLOBAL_ACCT_FAIL_LIMIT = 10;
const LOGIN_ACCT_WINDOW_MS = 15 * 60_000;
const LOGIN_PROGRESSIVE_COOLDOWNS_MS = [5 * 60_000, 15 * 60_000];

function tooManyAttemptsResponse(message: string, retryAfterSeconds: number): NextResponse {
  return NextResponse.json(
    { error: message, code: 'RATE_LIMITED', retryAfterSeconds },
    {
      status: 429,
      headers: {
        'Retry-After': String(Math.max(1, retryAfterSeconds)),
      },
    }
  );
}

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIpForAudit(req);
    const ipBurst = await checkRequestRateLimit(req, 'login', LOGIN_IP_BURST_LIMIT, LOGIN_IP_BURST_WINDOW_MS, 'ip');
    if (!ipBurst.allowed) {
      return tooManyAttemptsResponse('Too many login attempts. Please wait a minute.', ipBurst.retryAfterSeconds);
    }

    const body = await parseBoundedJson(req, DEFAULT_AUTH_MAX_BODY_BYTES);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const rawPortal = body.portal;

    let expectedPortal: 'customer' | 'staff' | 'ceo' | 'gnv_staff' | 'root_control' | undefined;
    if (rawPortal !== undefined && rawPortal !== null && rawPortal !== '') {
      if (
        rawPortal !== 'customer' &&
        rawPortal !== 'staff' &&
        rawPortal !== 'ceo' &&
        rawPortal !== 'gnv_staff' &&
        rawPortal !== 'root_control'
      ) {
        return NextResponse.json({ error: 'Invalid portal selection', code: 'INVALID_PORTAL' }, { status: 400 });
      }
      expectedPortal = rawPortal;
    }

    if (!email || email.length > 254 || !password) {
      return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
    }

    // Pre-check per-(IP, account) and global account lockouts BEFORE expensive scrypt verification
    const ipAcctKey = `login-ip-acct:${email}`;
    const globalAcctKey = `login-global-acct:${email}`;
    const [ipAcctStatus, globalAcctStatus] = await Promise.all([
      peekRateLimit(req, ipAcctKey, LOGIN_IP_ACCT_FAIL_LIMIT, LOGIN_ACCT_WINDOW_MS, 'ip'),
      peekRateLimit(req, globalAcctKey, LOGIN_GLOBAL_ACCT_FAIL_LIMIT, LOGIN_ACCT_WINDOW_MS, 'global'),
    ]);

    if (!ipAcctStatus.allowed || !globalAcctStatus.allowed) {
      const retryAfter = Math.max(ipAcctStatus.retryAfterSeconds, globalAcctStatus.retryAfterSeconds, 60);
      return tooManyAttemptsResponse(
        'Too many failed login attempts for this account. Please wait before trying again or reset your password.',
        retryAfter
      );
    }

    const db = await getDb();
    const lookupUser = await lookupLoginUserByEmailRpc(db, email);
    const user = lookupUser
      ? ({
          ...lookupUser,
          role: lookupUser.emp_role,
        } as Record<string, unknown>)
      : undefined;

    let passwordMatched = false;
    if (password.length > MAX_VERIFY_PASSWORD_LENGTH) {
      passwordMatched = false;
    } else if (!user || typeof user.password_hash !== 'string') {
      await verifyDummyPasswordAsync(password);
      passwordMatched = false;
    } else {
      passwordMatched = await verifyPasswordAsync(password, String(user.password_hash));
    }

    if (!user || !passwordMatched) {
      const [ipFail, globalFail] = await Promise.all([
        recordRateLimitFailure(req, ipAcctKey, LOGIN_IP_ACCT_FAIL_LIMIT, LOGIN_ACCT_WINDOW_MS, 'ip'),
        recordRateLimitFailure(req, globalAcctKey, LOGIN_GLOBAL_ACCT_FAIL_LIMIT, LOGIN_ACCT_WINDOW_MS, 'global', {
          progressiveCooldownsMs: LOGIN_PROGRESSIVE_COOLDOWNS_MS,
        }),
      ]);

      if (!ipFail.allowed || !globalFail.allowed) {
        const retryAfter = Math.max(ipFail.retryAfterSeconds, globalFail.retryAfterSeconds, 60);
        return tooManyAttemptsResponse(
          'Too many failed login attempts for this account. Please wait before trying again or reset your password.',
          retryAfter
        );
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

    const isTenantPortalUser =
      user.portal_type === 'staff' ||
      user.portal_type === 'ceo' ||
      Boolean(user.employee_id) ||
      (Boolean(user.rider_id) && Boolean(user.rider_business_id));

    if (isTenantPortalUser) {
      if (String(user.business_status || '').toLowerCase() === 'archived') {
        return NextResponse.json(
          {
            error: 'This business account has been archived and portal sign-in is disabled. Contact GNV Support.',
            code: 'BUSINESS_ARCHIVED',
          },
          { status: 403 }
        );
      }
      if (Number(user.disable_staff_login ?? 0) === 1 || Number(user.full_lockdown ?? 0) === 1) {
        return NextResponse.json(
          {
            error: 'Staff and administrative login is currently disabled for this business. Contact GNV Support.',
            code: 'STAFF_LOGIN_DISABLED',
          },
          { status: 403 }
        );
      }
    }

    if (expectedPortal === 'staff' && user.portal_type === 'customer') {
      return NextResponse.json(
        { error: 'Customer accounts cannot sign in via the Staff Portal. Use Customer Login.' },
        { status: 403 }
      );
    }
    if (expectedPortal === 'staff' && user.portal_type === 'platform_admin') {
      return NextResponse.json(
        { error: 'Platform Administrator accounts must sign in via the main login portal.' },
        { status: 403 }
      );
    }
    if (expectedPortal === 'ceo' && (user.portal_type !== 'ceo' || user.role !== 'ceo')) {
      return NextResponse.json(
        { error: 'CEO portal sign-in is restricted to the verified Business Owner account.' },
        { status: 403 }
      );
    }
    if (expectedPortal === 'customer' && user.portal_type !== 'customer') {
      return NextResponse.json(
        { error: 'Staff, management, and administrator accounts must sign in through the main or Staff Login portal.' },
        { status: 403 }
      );
    }
    if (expectedPortal === 'gnv_staff' && user.portal_type !== 'platform_admin') {
      return NextResponse.json(
        { error: 'Access to GNV Internal Staff Portal is restricted to internal platform employees.' },
        { status: 403 }
      );
    }
    if (
      expectedPortal === 'root_control' &&
      (user.portal_type !== 'platform_admin' || user.platform_role !== 'root_admin')
    ) {
      return NextResponse.json(
        { error: 'Root Control login is strictly restricted to Level 1 Root Admin.' },
        { status: 403 }
      );
    }
    if (user.portal_type === 'platform_admin' && user.platform_account_status) {
      if (
        String(user.platform_account_status) !== 'active' ||
        ['suspended', 'terminated'].includes(String(user.platform_employment_status || 'active'))
      ) {
        return NextResponse.json(
          { error: 'Your GNV internal account is suspended or deactivated. Contact Root Admin.' },
          { status: 403 }
        );
      }
    }

    // Clear stale failed-attempt counters once password authentication succeeds
    await Promise.all([
      clearRateLimitBucket(req, ipAcctKey, 'ip'),
      clearRateLimitBucket(req, globalAcctKey, 'global'),
    ]);

    let mfaVerifiedAt: string | null = null;
    let requiresMfaEnrollment = false;
    const portalScope =
      user.portal_type === 'platform_admin'
        ? user.platform_role === 'root_admin'
          ? 'root_control'
          : user.platform_role === 'super_admin'
          ? 'super_admin'
          : 'gnv_staff'
        : 'standard';

    if (user.portal_type === 'platform_admin') {
      const checkAndTrackPlatformLogin = async (exec: DbClient) => {
        const pRow = (await exec
          .prepare(
            `SELECT p.account_status, p.employment_status, COALESCE(m.totp_enabled, 0) AS totp_enabled
             FROM users u
             LEFT JOIN platform_staff_profiles p ON p.user_id = u.id
             LEFT JOIN platform_mfa_credentials m ON m.user_id = u.id
             WHERE u.id = ? LIMIT 1`
          )
          .get(String(user.id))) as
          | { account_status?: string; employment_status?: string; totp_enabled?: number }
          | undefined;

        if (pRow?.account_status) {
          if (
            String(pRow.account_status) !== 'active' ||
            ['suspended', 'terminated'].includes(String(pRow.employment_status || 'active'))
          ) {
            return { blocked: true as const };
          }
        }

        const totpEnabled = Number(pRow?.totp_enabled ?? 0) === 1;
        const totpCode = typeof body.totpCode === 'string' ? body.totpCode.trim() : '';
        const recoveryCode = typeof body.recoveryCode === 'string' ? body.recoveryCode.trim() : '';

        if (!totpEnabled) {
          return { blocked: false as const, requiresEnrollment: true as const };
        }

        if (!totpCode && !recoveryCode) {
          return { blocked: false as const, requiresEnrollment: false as const, needsMfaCode: true as const };
        }

        const mfaRes = await verifyPlatformMfaFactor(exec, {
          userId: String(user.id),
          totpCode: totpCode || undefined,
          recoveryCode: recoveryCode || undefined,
        });
        if (!mfaRes.verified) {
          return { blocked: false as const, requiresEnrollment: false as const, mfaFailedReason: mfaRes.reason || 'Invalid authenticator code' };
        }

        const nowLogin = nowIso();
        await exec
          .prepare(`UPDATE platform_staff_profiles SET last_login_at = ?, updated_at = ? WHERE user_id = ?`)
          .run(nowLogin, nowLogin, user.id);

        return { blocked: false as const, requiresEnrollment: false as const, verifiedAt: nowLogin };
      };

      const pRes =
        db.dialect === 'postgres'
          ? await withPlatformAdminTransaction(String(user.id), checkAndTrackPlatformLogin)
          : await checkAndTrackPlatformLogin(db);

      if (pRes.blocked) {
        return NextResponse.json(
          { error: 'Your GNV internal account is suspended or deactivated. Contact Root Admin.' },
          { status: 403 }
        );
      }

      if (pRes.requiresEnrollment) {
        const enrollmentToken = createPlatformMfaChallengeToken(
          String(user.id),
          portalScope as 'gnv_staff' | 'root_control' | 'super_admin',
          10 * 60 * 1000,
          'enroll_mfa'
        );
        return NextResponse.json({
          ok: false,
          requiresMfaEnrollment: true,
          mfaMethods: ['totp'],
          enrollmentToken,
        });
      }

      if (pRes.needsMfaCode) {
        const challengeToken = createPlatformMfaChallengeToken(
          String(user.id),
          portalScope as 'gnv_staff' | 'root_control' | 'super_admin',
          5 * 60 * 1000,
          'login_mfa'
        );
        return NextResponse.json({
          ok: false,
          requiresMfa: true,
          mfaMethods: ['totp', 'recovery_code'],
          challengeToken,
        });
      }

      if (pRes.mfaFailedReason) {
        await recordRateLimitFailure(req, ipAcctKey, LOGIN_IP_ACCT_FAIL_LIMIT, LOGIN_ACCT_WINDOW_MS, 'ip');
        return NextResponse.json(
          { error: pRes.mfaFailedReason, code: 'INVALID_MFA_CODE' },
          { status: 401 }
        );
      }

      if (!pRes.verifiedAt) {
        return NextResponse.json(
          { error: 'Platform administrator MFA verification timestamp missing.', code: 'MFA_VERIFICATION_REQUIRED' },
          { status: 403 }
        );
      }

      mfaVerifiedAt = pRes.verifiedAt;
    }

    const session = await createUserSession({
      userId: String(user.id),
      businessId: user.business_id ? String(user.business_id) : user.rider_business_id ? String(user.rider_business_id) : null,
      branchId: user.branch_id ? String(user.branch_id) : user.rider_branch_id ? String(user.rider_branch_id) : null,
      portalType: user.portal_type as 'customer' | 'staff' | 'ceo' | 'platform_admin',
      mfaVerifiedAt,
      portalScope,
      deviceInfo: req.headers.get('user-agent') || '',
      ipAddress: ip,
    });

    if (user.portal_type === 'platform_admin') {
      const writeLoginAudit = async (exec: DbClient) =>
        recordAuditLog(exec, {
          businessId: null,
          actorUserId: String(user.id),
          actorName: String(user.full_name),
          action: 'platform_admin_login',
          entityType: 'platform_staff',
          entityId: String(user.id),
          ipAddress: ip,
          newValue: {
            platformRole: user.platform_role || null,
            mfaVerified: true,
            portalScope,
          },
        });
      if (db.dialect === 'postgres') {
        await withPlatformAdminTransaction(String(user.id), writeLoginAudit);
      } else {
        await writeLoginAudit(db);
      }
    }

    const requiresPasswordChange = Number(user.must_change_password ?? 0) === 1;
    const defaultRedirectTo =
      user.portal_type === 'platform_admin'
        ? user.platform_role === 'root_admin'
          ? '/root-control'
          : user.platform_role === 'super_admin'
          ? '/super-admin'
          : '/gnv-staff'
        : user.role === 'rider' || user.rider_id
        ? '/rider'
        : user.portal_type === 'ceo' || user.role === 'manager' || user.role === 'branch_manager' || user.role === 'delivery_manager'
        ? '/manager'
        : user.role === 'accountant'
        ? '/accountant'
        : user.portal_type === 'staff'
        ? '/staff'
        : '/customer';

    const authorizedPortal = resolveAuthorizedPortalPath({
      portalType: user.portal_type ? String(user.portal_type) : null,
      platformRole: user.platform_role ? String(user.platform_role) : null,
      role: user.role ? String(user.role) : null,
      riderId: user.rider_id ? String(user.rider_id) : null,
      mustChangePassword: false,
    });
    const redirectTo = requiresPasswordChange ? '/change-password' : defaultRedirectTo;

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
        mustChangePassword: requiresPasswordChange,
      },
      requiresPasswordChange,
      requiresMfaEnrollment,
      authorizedPortal,
      redirectTo,
    });

    res.cookies.set(SESSION_COOKIE_NAME, session.signedCookie, sessionCookieOptions(req));
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
