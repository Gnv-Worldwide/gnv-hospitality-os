import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { getDb } from '@/lib/db/client';

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

export function checkRateLimit(key: string, limit = 30, windowMs = 60_000): { allowed: boolean; remaining: number } {
  const now = Date.now();
  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: limit - 1 };
  }
  if (current.count >= limit) {
    return { allowed: false, remaining: 0 };
  }
  current.count += 1;
  return { allowed: true, remaining: limit - current.count };
}

export async function checkRequestRateLimit(
  req: NextRequest,
  key: string,
  limit = 30,
  windowMs = 60_000,
  scope: 'ip' | 'global' = 'ip'
): Promise<{ allowed: boolean; remaining: number }> {
  if (process.env.NODE_ENV === 'test') {
    return checkRateLimit(key, limit, windowMs);
  }

  const forwardedFor = req.headers.get('x-forwarded-for') || '';
  const forwardedIps = forwardedFor.split(',').map((value) => value.trim()).filter(Boolean);
  const ip = forwardedIps.at(-1) || 'unknown';
  const keyHash = crypto.createHash('sha256').update(scope === 'global' ? key : `${key}:${ip}`).digest('hex');
  const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
  const db = await getDb();
  const row = (await db
    .prepare(
      `INSERT INTO auth_rate_limit_buckets (key_hash, window_start_ms, request_count)
       VALUES (?, ?, 1)
       ON CONFLICT (key_hash, window_start_ms)
       DO UPDATE SET request_count = auth_rate_limit_buckets.request_count + 1
       RETURNING request_count`
    )
    .get(keyHash, windowStart)) as { request_count: number } | undefined;

  if (!row) {
    throw new Error('Persistent rate-limit counter did not return a result.');
  }
  if (crypto.randomInt(100) === 0) {
    await db
      .prepare(`DELETE FROM auth_rate_limit_buckets WHERE window_start_ms < ?`)
      .run(Date.now() - windowMs * 10);
  }
  return {
    allowed: Number(row.request_count) <= limit,
    remaining: Math.max(0, limit - Number(row.request_count)),
  };
}
