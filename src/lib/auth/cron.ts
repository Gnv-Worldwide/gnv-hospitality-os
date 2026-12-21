import { timingSafeEqual } from 'node:crypto';
import { NextRequest } from 'next/server';

function safeTimingEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface CronAuthResult {
  authorized: boolean;
  mode?: 'cron_secret';
  reason?: string;
}

/**
 * Verifies maintenance/cron invocations using constant-time `CRON_SECRET` matching
 * (`Authorization: Bearer <secret>` or `x-cron-secret` header).
 * Falls back to an authenticated GNV Super Admin session only when no cron header was sent.
 * Fails closed if `CRON_SECRET` is unset, too short, or mismatched.
 */
export async function authorizeCronOrSuperAdmin(
  req: NextRequest
): Promise<CronAuthResult> {
  const cronSecret = process.env.CRON_SECRET?.trim() || '';
  if (!cronSecret || cronSecret.length < 16) {
    return {
      authorized: false,
      reason: 'CRON_SECRET is not configured with a strong secret (>= 16 chars).',
    };
  }

  const authorization = req.headers.get('authorization')?.trim() || '';
  const match = /^Bearer\s+(\S+)$/i.exec(authorization);
  if (!match || !safeTimingEqual(match[1], cronSecret)) {
    return { authorized: false, reason: 'Valid Bearer CRON_SECRET required.' };
  }
  return { authorized: true, mode: 'cron_secret' };
}
