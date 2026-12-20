import { timingSafeEqual } from 'node:crypto';
import { NextRequest } from 'next/server';
import { getCurrentSession } from '@/lib/auth/session';

function safeTimingEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface CronAuthResult {
  authorized: boolean;
  mode?: 'cron_secret' | 'platform_admin';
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
  const authHeader = req.headers.get('authorization')?.trim() || '';
  const xCronSecret = req.headers.get('x-cron-secret')?.trim() || '';

  const suppliedSecret = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : xCronSecret;

  if (authHeader || xCronSecret) {
    if (!cronSecret || cronSecret.length < 16) {
      return {
        authorized: false,
        reason: 'CRON_SECRET is not configured with a strong secret (>= 16 chars).',
      };
    }
    if (!suppliedSecret || !safeTimingEqual(suppliedSecret, cronSecret)) {
      return {
        authorized: false,
        reason: 'Invalid CRON_SECRET credentials.',
      };
    }
    return { authorized: true, mode: 'cron_secret' };
  }

  const session = await getCurrentSession(req);
  if (session && session.portalType === 'platform_admin') {
    return { authorized: true, mode: 'platform_admin' };
  }

  return {
    authorized: false,
    reason: 'Cron secret or Super Admin authorization required',
  };
}
