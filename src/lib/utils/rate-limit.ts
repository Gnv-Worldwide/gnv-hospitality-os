import crypto from 'node:crypto';
import net from 'node:net';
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

function normalizeValidIp(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().slice(0, 64);
  if (!cleaned) return null;
  return net.isIP(cleaned) > 0 ? cleaned : null;
}

function extractRightmostValidIp(headerVal: string | null | undefined): string | null {
  if (!headerVal || typeof headerVal !== 'string') return null;
  const parts = headerVal.split(',').map((p) => p.trim()).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    const valid = normalizeValidIp(parts[i]);
    if (valid) return valid;
  }
  return null;
}

/**
 * Resolves a verified client IP from trusted platform/runtime sources only:
 * - Runtime socket/platform `req.ip` when available and valid.
 * - On Vercel (`VERCEL=1` or `VERCEL_ENV` set): `x-vercel-forwarded-for`, then `x-real-ip`
 *   (platform-controlled headers; client-supplied `x-forwarded-for` is ignored).
 * - On self-hosted deployments with `TRUST_PROXY_HEADERS=true` and scrubbed ingress headers:
 *   `x-real-ip`, then rightmost proxy-appended `x-forwarded-for`.
 * Returns `null` when no trustworthy IP can be established so unrelated callers are never
 * collapsed into a shared rate-limit bucket.
 */
export function getTrustedClientIp(req: NextRequest): string | null {
  const runtimeIp = normalizeValidIp((req as unknown as { ip?: string }).ip);
  if (runtimeIp) return runtimeIp;

  const isVercelEdge = process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV);
  if (isVercelEdge) {
    return (
      extractRightmostValidIp(req.headers.get('x-vercel-forwarded-for')) ||
      normalizeValidIp(req.headers.get('x-real-ip')) ||
      null
    );
  }

  if (process.env.TRUST_PROXY_HEADERS === 'true') {
    return (
      normalizeValidIp(req.headers.get('x-real-ip')) ||
      extractRightmostValidIp(req.headers.get('x-forwarded-for')) ||
      null
    );
  }

  return null;
}

/**
 * Returns a safe non-null IP string strictly for audit/session metadata logging.
 */
export function getClientIpForAudit(req: NextRequest): string {
  return getTrustedClientIp(req) || 'unknown';
}

function buildRateLimitKeyHash(req: NextRequest, key: string, scope: 'ip' | 'global'): string | null {
  if (scope === 'global') {
    return crypto.createHash('sha256').update(key).digest('hex');
  }
  const trustedIp = getTrustedClientIp(req);
  if (!trustedIp) return null;
  return crypto.createHash('sha256').update(`${key}:${trustedIp}`).digest('hex');
}

export async function pruneExpiredRateLimitBuckets(nowMs = Date.now()): Promise<number> {
  const db = await getDb();
  const legacyCutoff = nowMs - 60 * 60_000;
  const result = await db
    .prepare(
      `DELETE FROM auth_rate_limit_buckets
       WHERE (expires_at_ms > 0 AND expires_at_ms <= ? AND locked_until_ms <= ?)
          OR (expires_at_ms = 0 AND window_start_ms < ?)`
    )
    .run(nowMs, nowMs, legacyCutoff);
  return Number(result.changes || 0);
}

async function maybeCleanupExpiredRateLimitBuckets(nowMs: number): Promise<void> {
  if (crypto.randomInt(100) !== 0) return;
  await pruneExpiredRateLimitBuckets(nowMs);
}

export interface RateLimitStatus {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  count?: number;
}

/**
 * Read-only rate-limit / lockout inspection that does NOT increment counters.
 * Used as a pre-check before expensive password hashing.
 */
export async function peekRateLimit(
  req: NextRequest,
  key: string,
  limit = 30,
  windowMs = 60_000,
  scope: 'ip' | 'global' = 'ip'
): Promise<RateLimitStatus> {
  const keyHash = buildRateLimitKeyHash(req, key, scope);
  if (!keyHash) {
    // No trustworthy IP: do not enforce a shared fake-IP bucket; rely on global/account protections
    return { allowed: true, remaining: limit, retryAfterSeconds: 0, count: 0 };
  }

  const now = Date.now();
  const currentWindowStart = Math.floor(now / windowMs) * windowMs;
  const db = await getDb();

  const row = (await db
    .prepare(
      `SELECT request_count, expires_at_ms, locked_until_ms
       FROM auth_rate_limit_buckets
       WHERE key_hash = ?
         AND locked_until_ms > ?
       ORDER BY locked_until_ms DESC
       LIMIT 1`
    )
    .get(keyHash, now)) as
    | { request_count: number; expires_at_ms: number; locked_until_ms: number }
    | undefined;

  if (row && Number(row.locked_until_ms || 0) > now) {
    const lockedUntilMs = Number(row.locked_until_ms);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((lockedUntilMs - now) / 1000)),
      count: Number(row.request_count || 0),
    };
  }

  const activeWindowRow = (await db
    .prepare(
      `SELECT request_count
       FROM auth_rate_limit_buckets
       WHERE key_hash = ? AND window_start_ms = ? AND (expires_at_ms > ? OR expires_at_ms = 0)
       LIMIT 1`
    )
    .get(keyHash, currentWindowStart, now)) as { request_count: number } | undefined;

  const activeCount = Number(activeWindowRow?.request_count || 0);
  return {
    allowed: true,
    remaining: Math.max(0, limit - activeCount),
    retryAfterSeconds: 0,
    count: activeCount,
  };
}

/**
 * Atomically records a failed authentication/verification attempt and applies a bounded
 * temporary lockout once the failure threshold is reached.
 */
export async function recordRateLimitFailure(
  req: NextRequest,
  key: string,
  limit: number,
  windowMs: number,
  scope: 'ip' | 'global' = 'ip',
  options?: { progressiveCooldownsMs?: number[] }
): Promise<RateLimitStatus> {
  const keyHash = buildRateLimitKeyHash(req, key, scope);
  if (!keyHash) {
    return { allowed: true, remaining: limit, retryAfterSeconds: 0, count: 0 };
  }

  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const baseExpiresAtMs = windowStart + windowMs;
  const db = await getDb();

  const row = (await db
    .prepare(
      `INSERT INTO auth_rate_limit_buckets (key_hash, window_start_ms, request_count, expires_at_ms, locked_until_ms)
       VALUES (?, ?, 1, ?, 0)
       ON CONFLICT (key_hash, window_start_ms)
       DO UPDATE SET
         request_count = auth_rate_limit_buckets.request_count + 1,
         expires_at_ms = CASE
           WHEN excluded.expires_at_ms > auth_rate_limit_buckets.expires_at_ms THEN excluded.expires_at_ms
           ELSE auth_rate_limit_buckets.expires_at_ms
         END
       RETURNING request_count, expires_at_ms, locked_until_ms`
    )
    .get(keyHash, windowStart, baseExpiresAtMs)) as
    | { request_count: number; expires_at_ms: number; locked_until_ms: number }
    | undefined;

  if (!row) {
    throw new Error('Persistent rate-limit counter did not return a result.');
  }

  const count = Number(row.request_count || 0);
  let lockedUntilMs = Number(row.locked_until_ms || 0);
  let expiresAtMs = Number(row.expires_at_ms || baseExpiresAtMs);

  if (count >= limit && lockedUntilMs <= now) {
    const cooldowns = options?.progressiveCooldownsMs;
    let lockDurationMs = windowMs;
    if (cooldowns && cooldowns.length > 0) {
      const stage = count <= limit ? 0 : Math.min(cooldowns.length - 1, Math.floor((count - limit - 1) / 3) + 1);
      lockDurationMs = cooldowns[stage] ?? windowMs;
    }
    const targetLockedUntil = now + lockDurationMs;
    lockedUntilMs = targetLockedUntil;
    expiresAtMs = Math.max(expiresAtMs, targetLockedUntil);
    await db
      .prepare(
        `UPDATE auth_rate_limit_buckets
         SET locked_until_ms = CASE WHEN locked_until_ms < ? THEN ? ELSE locked_until_ms END,
             expires_at_ms = CASE WHEN expires_at_ms < ? THEN ? ELSE expires_at_ms END
         WHERE key_hash = ? AND window_start_ms = ?`
      )
      .run(targetLockedUntil, targetLockedUntil, expiresAtMs, expiresAtMs, keyHash, windowStart);
  }

  await maybeCleanupExpiredRateLimitBuckets(now);

  const isLocked = lockedUntilMs > now;
  return {
    allowed: count < limit && !isLocked,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds: isLocked ? Math.max(1, Math.ceil((lockedUntilMs - now) / 1000)) : 0,
    count,
  };
}

/**
 * Clears all rate-limit / failure buckets for a key upon successful authentication or reset.
 */
export async function clearRateLimitBucket(
  req: NextRequest,
  key: string,
  scope: 'ip' | 'global' = 'ip'
): Promise<void> {
  const keyHash = buildRateLimitKeyHash(req, key, scope);
  if (!keyHash) return;
  const db = await getDb();
  await db.prepare(`DELETE FROM auth_rate_limit_buckets WHERE key_hash = ?`).run(keyHash);
}

/**
 * Distributed DB-backed burst rate limiter (SQLite in test/local, PostgreSQL in production)
 * using explicit per-bucket expiration timestamps.
 */
export async function checkRequestRateLimit(
  req: NextRequest,
  key: string,
  limit = 30,
  windowMs = 60_000,
  scope: 'ip' | 'global' = 'ip'
): Promise<RateLimitStatus> {
  const keyHash = buildRateLimitKeyHash(req, key, scope);
  if (!keyHash) {
    // Do not assign unrelated users without a trustworthy IP into one shared bucket
    return { allowed: true, remaining: limit, retryAfterSeconds: 0, count: 0 };
  }

  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const expiresAtMs = windowStart + windowMs;
  const db = await getDb();

  const row = (await db
    .prepare(
      `INSERT INTO auth_rate_limit_buckets (key_hash, window_start_ms, request_count, expires_at_ms, locked_until_ms)
       VALUES (?, ?, 1, ?, 0)
       ON CONFLICT (key_hash, window_start_ms)
       DO UPDATE SET
         request_count = auth_rate_limit_buckets.request_count + 1,
         expires_at_ms = CASE
           WHEN excluded.expires_at_ms > auth_rate_limit_buckets.expires_at_ms THEN excluded.expires_at_ms
           ELSE auth_rate_limit_buckets.expires_at_ms
         END
       RETURNING request_count, expires_at_ms`
    )
    .get(keyHash, windowStart, expiresAtMs)) as { request_count: number; expires_at_ms: number } | undefined;

  if (!row) {
    throw new Error('Persistent rate-limit counter did not return a result.');
  }

  await maybeCleanupExpiredRateLimitBuckets(now);

  const count = Number(row.request_count || 0);
  const allowed = count <= limit;
  return {
    allowed,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((Number(row.expires_at_ms || expiresAtMs) - now) / 1000)),
    count,
  };
}
