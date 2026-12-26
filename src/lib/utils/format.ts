import type { NextRequest, NextResponse } from 'next/server';
import { AuthError } from '@/lib/auth/errors';

export const DEFAULT_AUTH_MAX_BODY_BYTES = 16 * 1024;
export const MAX_FILE_UPLOAD_BYTES = 4 * 1024 * 1024; // 4 MB strict cap across multipart uploads
export const MAX_FILE_UPLOAD_LABEL = '4 MB';
export const MAX_GUEST_ID_UPLOAD_BYTES = 3 * 1024 * 1024; // 3 MB binary cap for Base64-in-JSON guest IDs (~4.19 MB encoded)
export const MAX_GUEST_ID_UPLOAD_LABEL = '3 MB';
export const MAX_GUEST_ID_BASE64_CHARS = Math.ceil(MAX_GUEST_ID_UPLOAD_BYTES / 3) * 4; // 4,194,304 base64 chars
export const MAX_GUEST_ID_JSON_REQUEST_BYTES = 4_450_000; // Bounded JSON ceiling for guest registration/ID routes (< 4.5 MB Vercel limit)
export const MAX_MULTIPART_FILES_TOTAL_BYTES = 4_250_000; // Aggregate binary cap leaving multipart overhead headroom under Vercel 4.5 MB
export const MAX_MULTIPART_REQUEST_BYTES = 4_450_000; // Full HTTP multipart request ceiling safely below Vercel 4.5 MB limit

export function assertMultipartPayloadWithinLimit(
  req: NextRequest,
  maxRequestBytes = MAX_MULTIPART_REQUEST_BYTES
): void {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxRequestBytes) {
      throw new DomainError(
        `Upload request exceeds the ${MAX_FILE_UPLOAD_LABEL} serverless payload limit. Upload smaller or fewer files.`,
        413,
        'PAYLOAD_TOO_LARGE'
      );
    }
  }
}

export function assertFormDataTotalWithinLimit(
  formData: FormData,
  maxRequestBytes = MAX_MULTIPART_REQUEST_BYTES
): void {
  let estimatedBytes = 0;
  for (const [key, value] of formData.entries()) {
    estimatedBytes += Buffer.byteLength(key, 'utf8');
    if (value instanceof File) {
      estimatedBytes += value.size + 128;
    } else if (typeof value === 'string') {
      estimatedBytes += Buffer.byteLength(value, 'utf8') + 64;
    }
    if (estimatedBytes > maxRequestBytes) {
      throw new DomainError(
        `Total upload payload exceeds the ${MAX_FILE_UPLOAD_LABEL} request ceiling. Upload smaller or fewer files.`,
        413,
        'PAYLOAD_TOO_LARGE'
      );
    }
  }
}

export function assertUploadedFilesWithinLimits(
  files: Array<{ size: number; name?: string }>,
  maxSingleBytes = MAX_FILE_UPLOAD_BYTES,
  maxAggregateBytes = MAX_MULTIPART_FILES_TOTAL_BYTES
): void {
  let totalBytes = 0;
  for (const f of files) {
    if (f.size <= 0) {
      throw new DomainError('Empty file payload.', 400, 'EMPTY_UPLOAD');
    }
    if (f.size > maxSingleBytes) {
      throw new DomainError(
        `File${f.name ? ` "${f.name}"` : ''} exceeds the ${MAX_FILE_UPLOAD_LABEL} maximum limit.`,
        400,
        'FILE_TOO_LARGE'
      );
    }
    totalBytes += f.size;
  }
  if (files.length > 1 && totalBytes > maxAggregateBytes) {
    throw new DomainError(
      `Combined uploaded files exceed the ${MAX_FILE_UPLOAD_LABEL} request payload limit. Upload smaller or fewer files.`,
      413,
      'PAYLOAD_TOO_LARGE'
    );
  }
}

export function validateClientUploadFiles(
  files: File[],
  options?: { allowPdf?: boolean; maxSingleBytes?: number; maxAggregateBytes?: number }
): string | null {
  const maxSingle = options?.maxSingleBytes ?? MAX_FILE_UPLOAD_BYTES;
  const maxAggregate = options?.maxAggregateBytes ?? MAX_MULTIPART_FILES_TOTAL_BYTES;
  const allowPdf = options?.allowPdf ?? true;
  let totalBytes = 0;
  for (const file of files) {
    if (file.size <= 0) {
      return `File "${file.name}" is empty.`;
    }
    const declaredMime = (file.type || '').toLowerCase();
    if (declaredMime.startsWith('video/')) {
      return `Video uploads are disabled (${file.name}). Upload PNG, JPEG, or WebP images${allowPdf ? ' or PDF documents' : ''} up to ${MAX_FILE_UPLOAD_LABEL}.`;
    }
    if (file.size > maxSingle) {
      return `File "${file.name}" exceeds the ${MAX_FILE_UPLOAD_LABEL} maximum limit.`;
    }
    totalBytes += file.size;
  }
  if (files.length > 1 && totalBytes > maxAggregate) {
    return `Combined uploaded files exceed the ${MAX_FILE_UPLOAD_LABEL} submission limit. Upload smaller or fewer files.`;
  }
  return null;
}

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

export const DEFAULT_WEBHOOK_MAX_BODY_BYTES = 256 * 1024; // 256 KB strict bounded raw webhook payload limit

/**
 * Reads an incoming request body as an exact UTF-8 string using streaming chunk limits
 * so missing or spoofed Content-Length headers cannot cause unbounded memory buffering.
 */
export async function readBoundedRawBody(
  req: NextRequest,
  maxBytes = DEFAULT_WEBHOOK_MAX_BODY_BYTES
): Promise<string> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new DomainError('Request payload exceeds allowed size limit.', 413, 'PAYLOAD_TOO_LARGE');
    }
  }

  if (req.body && typeof req.body.getReader === 'function') {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new DomainError('Request payload exceeds allowed size limit.', 413, 'PAYLOAD_TOO_LARGE');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (totalBytes === 0) return '';
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    throw new DomainError('Unable to read request body.', 400, 'INVALID_BODY');
  }
  if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
    throw new DomainError('Request payload exceeds allowed size limit.', 413, 'PAYLOAD_TOO_LARGE');
  }
  return rawText;
}

/**
 * Parses a JSON object body from an incoming request with strict byte-size limits
 * and clean 400/413 errors instead of unhandled JSON parsing 500s.
 */
export async function parseBoundedJson<T extends Record<string, unknown> = Record<string, unknown>>(
  req: NextRequest,
  maxBytes = DEFAULT_AUTH_MAX_BODY_BYTES
): Promise<T> {
  const rawText = await readBoundedRawBody(req, maxBytes);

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
