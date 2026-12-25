import { NextRequest } from 'next/server';
import { computeTotpAtStep } from '@/lib/auth/totp';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as platformMfaRoute } from '@/app/api/auth/platform-mfa/route';

const enrolledSecrets = new Map<
  string,
  { secret: string; recoveryCodes: string[]; lastStep: number | null }
>();

function makeReq(url: string, body: unknown) {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Authenticates a platform admin via the real login -> mandatory TOTP enrollment / challenge flow.
 * Performs no auth bypasses.
 */
export async function loginPlatformAdminWithMfaInTest(
  email: string,
  password: string,
  options?: { portal?: string; dbKey?: string }
): Promise<{
  status: number;
  cookie: string;
  body: Record<string, unknown>;
}> {
  const key = `${options?.dbKey || process.env.HOSPITALITY_DB_PATH || 'default'}:${email.trim().toLowerCase()}`;
  const loginRes = await loginRoute(
    makeReq('http://localhost/api/auth/login', {
      email,
      password,
      ...(options?.portal ? { portal: options.portal } : {}),
    })
  );
  const loginBody = (await loginRes.json()) as Record<string, unknown>;

  if (loginRes.status !== 200) {
    return { status: loginRes.status, cookie: '', body: loginBody };
  }

  if (loginBody.requiresMfaEnrollment && loginBody.enrollmentToken) {
    const startRes = await platformMfaRoute(
      makeReq('http://localhost/api/auth/platform-mfa', {
        action: 'enroll_start',
        enrollmentToken: String(loginBody.enrollmentToken),
      })
    );
    const startBody = (await startRes.json()) as {
      base32Secret: string;
      recoveryCodes: string[];
    };
    const step = Math.floor(Date.now() / 1000 / 30);
    const code = computeTotpAtStep(startBody.base32Secret, step);
    const confirmRes = await platformMfaRoute(
      makeReq('http://localhost/api/auth/platform-mfa', {
        action: 'enroll_confirm',
        enrollmentToken: String(loginBody.enrollmentToken),
        totpCode: code,
      })
    );
    const confirmBody = (await confirmRes.json()) as Record<string, unknown>;
    enrolledSecrets.set(key, {
      secret: startBody.base32Secret,
      recoveryCodes: [...(startBody.recoveryCodes || [])],
      lastStep: step,
    });
    return {
      status: confirmRes.status,
      cookie: confirmRes.cookies.get(SESSION_COOKIE_NAME)?.value || '',
      body: confirmBody,
    };
  }

  if (loginBody.requiresMfa && loginBody.challengeToken) {
    const creds = enrolledSecrets.get(key);
    if (!creds) {
      throw new Error(`No TOTP secret cached in test helper for ${key}`);
    }
    const baseStep = Math.floor(Date.now() / 1000 / 30);
    let mfaPayload: Record<string, string> = {
      action: 'verify_login',
      challengeToken: String(loginBody.challengeToken),
    };
    if (creds.lastStep === null || baseStep > creds.lastStep) {
      mfaPayload.totpCode = computeTotpAtStep(creds.secret, baseStep);
      creds.lastStep = baseStep;
    } else if (creds.lastStep === baseStep) {
      mfaPayload.totpCode = computeTotpAtStep(creds.secret, baseStep + 1);
      creds.lastStep = baseStep + 1;
    } else if (creds.recoveryCodes.length > 0) {
      mfaPayload.recoveryCode = creds.recoveryCodes.pop()!;
    } else {
      throw new Error(`Exhausted TOTP steps and recovery codes in same 30s test window for ${key}`);
    }

    const verRes = await platformMfaRoute(
      makeReq('http://localhost/api/auth/platform-mfa', mfaPayload)
    );
    const verBody = (await verRes.json()) as Record<string, unknown>;
    return {
      status: verRes.status,
      cookie: verRes.cookies.get(SESSION_COOKIE_NAME)?.value || '',
      body: verBody,
    };
  }

  return {
    status: loginRes.status,
    cookie: loginRes.cookies.get(SESSION_COOKIE_NAME)?.value || '',
    body: loginBody,
  };
}
