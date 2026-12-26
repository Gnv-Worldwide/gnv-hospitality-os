import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  getDb,
  nowIso,
  withPlatformAdminTransaction,
  withTransaction,
  type DbClient,
} from '@/lib/db/client';
import { verifyPasswordAsync } from '@/lib/auth/crypto';
import { issueEmailOtp, verifyEmailOtp } from '@/lib/auth/otp';
import { lookupLoginUserByEmailRpc } from '@/lib/auth/pg-auth-rpc';
import { resolvePlatformAuthority } from '@/lib/auth/platform-rbac';
import {
  createUserSession,
  requireSession,
  revokeAllSessionsForUser,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from '@/lib/auth/session';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';
import {
  createPlatformMfaChallengeToken,
  provisionPlatformTotpCredentials,
  verifyAndActivatePlatformTotp,
  verifyPlatformMfaChallengeToken,
  verifyPlatformMfaFactor,
} from '@/lib/auth/totp';
import { recordAuditLog } from '@/lib/domain/audit';
import { checkRequestRateLimit, getClientIpForAudit } from '@/lib/utils/rate-limit';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

function runInPlatformTx<T>(
  db: DbClient,
  actorId: string,
  fn: (tx: DbClient) => Promise<T>
): Promise<T> {
  return db.dialect === 'postgres' ? withPlatformAdminTransaction(actorId, fn) : withTransaction(fn);
}

// Guard concurrent / duplicate enroll_start requests (e.g. React StrictMode double mount) for the same signed enrollment token.
const pendingEnrollProvisions = new Map<
  string,
  {
    expiresAt: number;
    promise: Promise<{
      blocked: boolean;
      totp?: { otpauthUri: string; base32Secret: string; recoveryCodes: string[] };
    }>;
  }
>();

function hashEnrollmentKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function POST(req: NextRequest) {
  try {
    const rl = await checkRequestRateLimit(req, 'platform-mfa', 20, 15 * 60_000, 'ip');
    if (!rl.allowed) {
      return NextResponse.json(
        { error: 'Too many MFA verification attempts. Please try again later.' },
        { status: 429 }
      );
    }

    const body = await parseBoundedJson<{
      action?: string;
      challengeToken?: string;
      enrollmentToken?: string;
      totpCode?: string;
      currentTotpCode?: string;
      currentCode?: string;
      recoveryCode?: string;
      emailOtpCode?: string;
      email?: string;
      password?: string;
    }>(req, 16 * 1024);

    const action = String(body.action || 'verify_login');
    const db = await getDb();
    const ip = getClientIpForAudit(req);

    // 1. Complete second-factor login challenge
    if (action === 'verify_login') {
      const chal = verifyPlatformMfaChallengeToken(String(body.challengeToken || ''), 'login_mfa');
      if (!chal) {
        return NextResponse.json({ error: 'Invalid or expired MFA challenge.' }, { status: 401 });
      }

      const outcome = await runInPlatformTx(db, chal.userId, async (tx) => {
        const authority = await resolvePlatformAuthority(tx, chal.userId, { inPlatformTx: true });
        if (!authority.totpEnabled) {
          return { failed: true as const, status: 403, reason: 'MFA enrollment is required first.' };
        }
        const mfaCheck = await verifyPlatformMfaFactor(tx, {
          userId: authority.userId,
          totpCode: body.totpCode,
          recoveryCode: body.recoveryCode,
        });
        if (!mfaCheck.verified) {
          await recordAuditLog(tx, {
            businessId: null,
            actorUserId: authority.userId,
            actorName: authority.fullName,
            action: 'platform_mfa_failed',
            entityType: 'platform_staff',
            entityId: authority.userId,
            ipAddress: ip,
            newValue: { reason: mfaCheck.reason },
          });
          return { failed: true as const, status: 401, reason: mfaCheck.reason || 'MFA verification failed' };
        }

        if (body.emailOtpCode) {
          await verifyEmailOtp(tx, {
            email: authority.email,
            purpose: 'login_mfa',
            code: String(body.emailOtpCode),
          });
        }

        const now = nowIso();
        await tx
          .prepare(`UPDATE platform_staff_profiles SET last_login_at = ?, updated_at = ? WHERE user_id = ?`)
          .run(now, now, authority.userId);

        const session = await createUserSession({
          userId: authority.userId,
          portalType: 'platform_admin',
          mfaVerifiedAt: now,
          portalScope: chal.portalScope,
          deviceInfo: req.headers.get('user-agent') || '',
          ipAddress: ip,
          tx,
        });

        const userRow = (await tx
          .prepare(`SELECT must_change_password FROM users WHERE id = ?`)
          .get(authority.userId)) as { must_change_password?: number } | undefined;
        const requiresPasswordChange = Number(userRow?.must_change_password ?? 0) === 1;
        const authorizedPortal = resolveAuthorizedPortalPath({
          portalType: 'platform_admin',
          platformRole: authority.roleSlug,
          mustChangePassword: false,
        });

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: authority.userId,
          actorName: authority.fullName,
          action: 'platform_admin_login',
          entityType: 'platform_staff',
          entityId: authority.userId,
          ipAddress: ip,
          newValue: {
            roleSlug: authority.roleSlug,
            mfaMethod: mfaCheck.method,
            portalScope: chal.portalScope,
          },
        });

        return {
          failed: false as const,
          authority,
          mfaCheck,
          session,
          requiresPasswordChange,
          authorizedPortal,
          redirectTo: requiresPasswordChange ? '/change-password' : authorizedPortal,
        };
      });

      if (outcome.failed) {
        return NextResponse.json({ error: outcome.reason }, { status: outcome.status });
      }

      const res = NextResponse.json({
        ok: true,
        mfaMethod: outcome.mfaCheck.method,
        remainingRecoveryCodes: outcome.mfaCheck.remainingRecoveryCodes,
        requiresPasswordChange: outcome.requiresPasswordChange,
        authorizedPortal: outcome.authorizedPortal,
        redirectTo: outcome.redirectTo,
        user: {
          id: outcome.authority.userId,
          email: outcome.authority.email,
          fullName: outcome.authority.fullName,
          portalType: 'platform_admin',
          platformRole: outcome.authority.roleSlug,
          hierarchyLevel: outcome.authority.hierarchyLevel,
        },
      });
      res.cookies.set(SESSION_COOKIE_NAME, outcome.session.signedCookie, sessionCookieOptions(req));
      return res;
    }

    // 2. Start / Confirm mandatory TOTP enrollment via signed enrollmentToken OR active MFA-verified session
    if (action === 'enroll_start' || action === 'enroll_confirm') {
      let targetUserId = '';
      let targetScope: 'gnv_staff' | 'root_control' | 'super_admin' = 'gnv_staff';
      let activeSessionId: string | null = null;
      let isRotation = false;

      if (body.enrollmentToken) {
        const enrollChal = verifyPlatformMfaChallengeToken(String(body.enrollmentToken), 'enroll_mfa');
        if (!enrollChal) {
          return NextResponse.json({ error: 'Invalid or expired MFA enrollment token.' }, { status: 401 });
        }
        targetUserId = enrollChal.userId;
        targetScope = enrollChal.portalScope;
      } else {
        const session = await requireSession(req);
        if (session.portalType !== 'platform_admin') {
          return NextResponse.json({ error: 'Platform staff account required' }, { status: 403 });
        }
        targetUserId = session.userId;
        targetScope = (session.portalScope as typeof targetScope) || 'gnv_staff';
        activeSessionId = session.sessionId;
        isRotation = Boolean(session.mfaVerifiedAt);
      }

      if (action === 'enroll_start') {
        const tokenCacheKey = body.enrollmentToken ? hashEnrollmentKey(String(body.enrollmentToken)) : '';
        const nowMs = Date.now();
        if (pendingEnrollProvisions.size > 100) {
          for (const [k, v] of pendingEnrollProvisions.entries()) {
            if (v.expiresAt <= nowMs) pendingEnrollProvisions.delete(k);
          }
        }

        const cached = tokenCacheKey ? pendingEnrollProvisions.get(tokenCacheKey) : undefined;
        let provisionPromise =
          cached && cached.expiresAt > nowMs ? cached.promise : undefined;

        if (!provisionPromise) {
          const currentMfaCode = String(body.currentTotpCode || body.currentCode || '').trim();
          provisionPromise = runInPlatformTx(db, targetUserId, async (tx) => {
            const authority = await resolvePlatformAuthority(tx, targetUserId, { inPlatformTx: true });
            const cred = (await tx
              .prepare(`SELECT totp_enabled FROM platform_mfa_credentials WHERE user_id = ? LIMIT 1`)
              .get(authority.userId)) as { totp_enabled?: number } | undefined;
            if (Number(cred?.totp_enabled ?? 0) === 1) {
              if (!isRotation || !currentMfaCode) {
                return { blocked: true as const };
              }
              const verifiedExisting = await verifyPlatformMfaFactor(tx, {
                userId: authority.userId,
                totpCode: currentMfaCode,
              });
              if (!verifiedExisting.verified) {
                return { blocked: true as const };
              }
            }
            const totp = await provisionPlatformTotpCredentials(tx, {
              userId: authority.userId,
              email: authority.email,
              enableImmediately: false,
            });
            return { blocked: false as const, totp };
          });

          if (tokenCacheKey) {
            pendingEnrollProvisions.set(tokenCacheKey, {
              expiresAt: nowMs + 60_000,
              promise: provisionPromise,
            });
            provisionPromise.catch(() => {
              pendingEnrollProvisions.delete(tokenCacheKey);
            });
          }
        }

        const provisioned = await provisionPromise;

        if (provisioned.blocked || !provisioned.totp) {
          if (tokenCacheKey) pendingEnrollProvisions.delete(tokenCacheKey);
          return NextResponse.json(
            { error: 'Verify your existing authenticator code before rotating MFA secrets.' },
            { status: 403 }
          );
        }

        return NextResponse.json({
          ok: true,
          otpauthUri: provisioned.totp.otpauthUri,
          base32Secret: provisioned.totp.base32Secret,
          recoveryCodes: provisioned.totp.recoveryCodes,
        });
      }

      if (body.enrollmentToken) {
        pendingEnrollProvisions.delete(hashEnrollmentKey(String(body.enrollmentToken)));
      }

      const confirmed = await runInPlatformTx(db, targetUserId, async (tx) => {
        const authority = await resolvePlatformAuthority(tx, targetUserId, { inPlatformTx: true });
        const check = await verifyAndActivatePlatformTotp(
          tx,
          authority.userId,
          String(body.totpCode || '')
        );
        if (!check.activated) {
          return { activated: false as const, reason: check.reason };
        }
        const now = nowIso();
        await tx
          .prepare(`UPDATE platform_staff_profiles SET last_login_at = ?, updated_at = ? WHERE user_id = ?`)
          .run(now, now, authority.userId);

        let newSess: { signedCookie: string; sessionId: string } | null = null;
        if (activeSessionId) {
          await tx
            .prepare(`UPDATE sessions SET mfa_verified_at = ? WHERE id = ? AND revoked_at IS NULL`)
            .run(now, activeSessionId);
        } else {
          newSess = await createUserSession({
            userId: authority.userId,
            portalType: 'platform_admin',
            mfaVerifiedAt: now,
            portalScope: targetScope,
            deviceInfo: req.headers.get('user-agent') || '',
            ipAddress: ip,
            tx,
          });
        }

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: authority.userId,
          actorName: authority.fullName,
          action: 'platform_mfa_enrolled',
          entityType: 'platform_staff',
          entityId: authority.userId,
          ipAddress: ip,
        });

        const authorizedPortal = resolveAuthorizedPortalPath({
          portalType: 'platform_admin',
          platformRole: authority.roleSlug,
          mustChangePassword: false,
        });

        return {
          activated: true as const,
          now,
          newSess,
          authority,
          authorizedPortal,
        };
      });

      if (!confirmed.activated) {
        return NextResponse.json({ error: confirmed.reason || 'Invalid TOTP code' }, { status: 400 });
      }

      const res = NextResponse.json({
        ok: true,
        totpEnabled: true,
        mfaVerifiedAt: confirmed.now,
        authorizedPortal: confirmed.authorizedPortal,
        redirectTo: confirmed.authorizedPortal,
        user: {
          id: confirmed.authority.userId,
          email: confirmed.authority.email,
          fullName: confirmed.authority.fullName,
          portalType: 'platform_admin',
          platformRole: confirmed.authority.roleSlug,
          hierarchyLevel: confirmed.authority.hierarchyLevel,
        },
      });
      if (confirmed.newSess) {
        res.cookies.set(SESSION_COOKIE_NAME, confirmed.newSess.signedCookie, sessionCookieOptions(req));
      }
      return res;
    }

    // 3. Recovery workflow for lost authenticator device (requires password + recovery code; Email OTP secondary)
    if (action === 'mfa_recovery_request') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) {
        return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
      }
      const u = await lookupLoginUserByEmailRpc(db, email);
      if (!u || u.portal_type !== 'platform_admin' || !u.is_active) {
        return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
      }
      const okPw = await verifyPasswordAsync(password, String(u.password_hash));
      if (!okPw) {
        return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
      }
      const issued = await issueEmailOtp(db, {
        userId: String(u.id),
        email: String(u.email),
        fullName: String(u.full_name),
        purpose: 'mfa_recovery',
      });
      return NextResponse.json({
        ok: true,
        expiresAt: issued.expiresAt,
        cooldownSeconds: issued.cooldownSeconds,
      });
    }

    if (action === 'mfa_recovery_confirm') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const recoveryCode = String(body.recoveryCode || '').trim();
      const emailOtpCode = String(body.emailOtpCode || '').trim();
      if (!email || !password || !recoveryCode || !emailOtpCode) {
        return NextResponse.json(
          { error: 'Email, password, email OTP code, and a backup recovery code are all required.' },
          { status: 400 }
        );
      }
      const u = await lookupLoginUserByEmailRpc(db, email);
      if (!u || u.portal_type !== 'platform_admin' || !u.is_active) {
        return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
      }
      const okPw = await verifyPasswordAsync(password, String(u.password_hash));
      if (!okPw) {
        return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
      }

      const recovered = await runInPlatformTx(db, String(u.id), async (tx) => {
        await verifyEmailOtp(tx, {
          email: String(u.email),
          purpose: 'mfa_recovery',
          code: emailOtpCode,
        });
        const factorRes = await verifyPlatformMfaFactor(tx, {
          userId: String(u.id),
          recoveryCode,
        });
        if (!factorRes.verified) {
          return { failed: true as const, reason: factorRes.reason || 'Invalid recovery code' };
        }
        await revokeAllSessionsForUser(tx, String(u.id));
        const nextTotp = await provisionPlatformTotpCredentials(tx, {
          userId: String(u.id),
          email: String(u.email),
          enableImmediately: false,
        });
        const portalScope =
          u.platform_role === 'root_admin'
            ? 'root_control'
            : u.platform_role === 'super_admin'
            ? 'super_admin'
            : 'gnv_staff';
        const enrollmentToken = createPlatformMfaChallengeToken(
          String(u.id),
          portalScope,
          10 * 60 * 1000,
          'enroll_mfa'
        );
        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: String(u.id),
          actorName: String(u.full_name),
          action: 'platform_mfa_recovered',
          entityType: 'platform_staff',
          entityId: String(u.id),
          ipAddress: ip,
        });
        return { failed: false as const, nextTotp, enrollmentToken };
      });

      if (recovered.failed) {
        return NextResponse.json({ error: recovered.reason }, { status: 401 });
      }

      return NextResponse.json({
        ok: true,
        requiresMfaEnrollment: true,
        enrollmentToken: recovered.enrollmentToken,
        otpauthUri: recovered.nextTotp.otpauthUri,
        base32Secret: recovered.nextTotp.base32Secret,
        recoveryCodes: recovered.nextTotp.recoveryCodes,
      });
    }

    // 4. Step-up & secondary email OTP for already authenticated platform admins
    const session = await requireSession(req);
    if (session.portalType !== 'platform_admin') {
      return NextResponse.json({ error: 'Platform staff account required' }, { status: 403 });
    }

    if (action === 'send_secondary_email_otp') {
      const issued = await runInPlatformTx(db, session.userId, async (tx) => {
        const authority = await resolvePlatformAuthority(tx, session.userId, { inPlatformTx: true });
        return issueEmailOtp(tx, {
          userId: authority.userId,
          email: authority.email,
          fullName: authority.fullName,
          purpose: 'sensitive_action_mfa',
        });
      });
      return NextResponse.json({
        ok: true,
        expiresAt: issued.expiresAt,
        cooldownSeconds: issued.cooldownSeconds,
      });
    }

    if (action === 'step_up') {
      const stepRes = await runInPlatformTx(db, session.userId, async (tx) => {
        const authority = await resolvePlatformAuthority(tx, session.userId, { inPlatformTx: true });
        const mfaCheck = await verifyPlatformMfaFactor(tx, {
          userId: authority.userId,
          totpCode: body.totpCode,
          recoveryCode: body.recoveryCode,
        });
        if (!mfaCheck.verified) {
          return { failed: true as const, reason: mfaCheck.reason || 'Step-up MFA verification failed' };
        }
        if (authority.isRootAdmin && body.emailOtpCode) {
          await verifyEmailOtp(tx, {
            email: authority.email,
            purpose: 'sensitive_action_mfa',
            code: String(body.emailOtpCode),
          });
        }
        const now = nowIso();
        await tx
          .prepare(`UPDATE sessions SET mfa_verified_at = ? WHERE id = ? AND revoked_at IS NULL`)
          .run(now, session.sessionId);
        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: authority.userId,
          actorName: authority.fullName,
          action: 'platform_mfa_step_up',
          entityType: 'platform_staff',
          entityId: authority.userId,
          ipAddress: ip,
          newValue: { method: mfaCheck.method },
        });
        return { failed: false as const, now, method: mfaCheck.method };
      });

      if (stepRes.failed) {
        return NextResponse.json({ error: stepRes.reason }, { status: 401 });
      }
      return NextResponse.json({ ok: true, mfaVerifiedAt: stepRes.now, method: stepRes.method });
    }

    return NextResponse.json({ error: 'Unsupported MFA action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
