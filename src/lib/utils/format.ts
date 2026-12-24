import type { NextRequest, NextResponse } from 'next/server';
import { AuthError } from '@/lib/auth/errors';

export const DEFAULT_AUTH_MAX_BODY_BYTES = 16 * 1024;

export function generateRef(prefix: string): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.random().toString(36).substring(2, 7).toUpperCase();
  return `${prefix}-${datePart}-${rand}`;
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function formatMoney(amount: number, currency = 'NGN'): string {
  try {
    return new Intl.NumberFormat('en-NG', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Parses a JSON object body from an incoming request with strict byte-size limits
 * and clean 400/413 errors instead of unhandled JSON parsing 500s.
 */
export async function parseBoundedJson<T extends Record<string, unknown> = Record<string, unknown>>(
  req: NextRequest,
  maxBytes = DEFAULT_AUTH_MAX_BODY_BYTES
): Promise<T> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new DomainError('Request payload exceeds allowed size limit.', 413, 'PAYLOAD_TOO_LARGE');
    }
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    throw new DomainError('Unable to read request body.', 400, 'INVALID_JSON');
  }

  if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
    throw new DomainError('Request payload exceeds allowed size limit.', 413, 'PAYLOAD_TOO_LARGE');
  }

  if (!rawText.trim()) {
    throw new DomainError('Request body must be valid JSON.', 400, 'INVALID_JSON');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new DomainError('Invalid JSON request body.', 400, 'INVALID_JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DomainError('Request body must be a JSON object.', 400, 'INVALID_JSON');
  }

  return parsed as T;
}

export function handleApiError(error: unknown): NextResponse {
  if (error instanceof AuthError) {
    return Response.json({ error: error.message, code: error.code }, { status: error.status }) as unknown as NextResponse;
  }
  if (error instanceof DomainError) {
    return Response.json({ error: error.message, code: error.code }, { status: error.status }) as unknown as NextResponse;
  }
  const errCode = (error as { code?: string })?.code;
  const rawMsg = error instanceof Error ? error.message : String(error || '');
  const lowMsg = rawMsg.toLowerCase();
  if (
    errCode === '23505' ||
    errCode === 'SQLITE_CONSTRAINT_UNIQUE' ||
    errCode === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
    lowMsg.includes('unique constraint failed') ||
    lowMsg.includes('duplicate key value violates unique constraint')
  ) {
    return Response.json(
      {
        error: 'A record with this unique identifier already exists.',
        code: 'DUPLICATE_CONFLICT',
      },
      { status: 409 }
    ) as unknown as NextResponse;
  }
  if (
    lowMsg.includes('connection timeout') ||
    lowMsg.includes('connection terminated') ||
    lowMsg.includes('timeout exceeded') ||
    lowMsg.includes('etimedout') ||
    lowMsg.includes('econnreset')
  ) {
    console.error('[API DB Timeout]', rawMsg);
    return Response.json(
      {
        error: 'Database connection timed out temporarily. No duplicate account was created — please try again in a few seconds.',
        code: 'DB_CONNECTION_TIMEOUT',
      },
      { status: 503 }
    ) as unknown as NextResponse;
  }
  console.error('[API Error]', error);
  const isProd = process.env.NODE_ENV === 'production';
  const message = isProd
    ? 'Internal server error'
    : error instanceof Error
      ? error.message
      : 'Internal server error';
  return Response.json({ error: message }, { status: 500 }) as unknown as NextResponse;
}

export class DomainError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'DOMAIN_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}
