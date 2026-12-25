import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  createSignedResourceSignature,
  decryptBytes,
  encryptBytes,
  verifySignedResourceSignature,
} from '@/lib/auth/crypto';
import { DomainError } from '@/lib/utils/format';

export type VerifiedImageMime = 'image/png' | 'image/jpeg' | 'image/webp';
export type VerifiedAttachmentMime =
  | VerifiedImageMime
  | 'application/pdf'
  | 'video/mp4'
  | 'video/webm'
  | 'video/quicktime';

export interface VerifiedImageInspection {
  mimeType: VerifiedImageMime;
  ext: 'png' | 'jpg' | 'webp';
}

export interface VerifiedAttachmentInspection {
  mimeType: VerifiedAttachmentMime;
  ext: 'png' | 'jpg' | 'webp' | 'pdf' | 'mp4' | 'webm' | 'mov';
  kind: 'image' | 'pdf' | 'video';
}

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_PDF_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_VIDEO_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

/**
 * Verifies actual binary magic bytes instead of trusting HTTP Content-Type or filename extensions.
 * Rejects SVG, HTML, scripts, PDFs, or polyglot files disguised with image extensions.
 */
export function inspectImageMagicBytes(buf: Buffer): VerifiedImageInspection | null {
  if (!buf || buf.byteLength < 12) return null;

  // Reject text-based XML / SVG / HTML payloads even if trailing bytes exist
  const headText = buf.subarray(0, Math.min(256, buf.byteLength)).toString('utf8').trimStart().toLowerCase();
  if (
    headText.startsWith('<svg') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<script')
  ) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // WEBP: "RIFF" .... "WEBP"
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }

  return null;
}

export function getPublicUploadDir(): string {
  return path.resolve(process.cwd(), 'data', 'uploads');
}

export function getPrivateFilesRoot(): string {
  return path.resolve(process.cwd(), '.private_storage', 'tenant_files');
}

export function isProductionStorageRequired(): boolean {
  return (
    process.env.NODE_ENV === 'production' &&
    process.env.NEXT_PHASE !== 'phase-production-build'
  );
}

export function getSupabaseStorageRuntimeConfig(
  kind: 'public_asset' | 'private_file' | 'guest_id' | 'private_doc'
): {
  url: string;
  serviceKey: string;
  bucket: string;
} | null {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/$/, '');
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  let bucket: string;
  if (kind === 'public_asset') {
    bucket = (
      process.env.BUSINESS_ASSETS_STORAGE_BUCKET ||
      process.env.PUBLIC_ASSETS_STORAGE_BUCKET ||
      'business-assets-public'
    ).trim();
  } else if (kind === 'guest_id') {
    bucket = (process.env.GUEST_ID_STORAGE_BUCKET || 'guest-ids-private').trim();
  } else if (kind === 'private_doc') {
    bucket = (
      process.env.PRIVATE_DOCS_STORAGE_BUCKET ||
      process.env.GUEST_ID_STORAGE_BUCKET ||
      'private-docs'
    ).trim();
  } else {
    bucket = (
      process.env.GUEST_ID_STORAGE_BUCKET ||
      process.env.PRIVATE_DOCS_STORAGE_BUCKET ||
      'guest-ids-private'
    ).trim();
  }

  const missingOrPlaceholder =
    !url ||
    !serviceKey ||
    url.includes('[YOUR-') ||
    serviceKey.startsWith('paste-') ||
    serviceKey.startsWith('replace-');

  if (missingOrPlaceholder) {
    if (isProductionStorageRequired()) {
      throw new DomainError(
        'Production storage configuration error: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured for persistent Supabase Storage. Local ephemeral disk storage is disabled in production.',
        503,
        'STORAGE_NOT_CONFIGURED'
      );
    }
    return null;
  }

  if (process.env.NODE_ENV === 'test' && process.env.ENABLE_SUPABASE_STORAGE_IN_TESTS !== 'true') {
    return null;
  }

  return { url, serviceKey, bucket };
}

async function ensureSupabaseBucket(
  cfg: { url: string; serviceKey: string; bucket: string },
  isPublic: boolean
): Promise<void> {
  try {
    const check = await fetch(`${cfg.url}/storage/v1/bucket/${encodeURIComponent(cfg.bucket)}`, {
      headers: { Authorization: `Bearer ${cfg.serviceKey}`, apikey: cfg.serviceKey },
      signal: AbortSignal.timeout(8000),
    });
    if (check.ok) return;
    const createRes = await fetch(`${cfg.url}/storage/v1/bucket`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.serviceKey}`,
        apikey: cfg.serviceKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: cfg.bucket, name: cfg.bucket, public: isPublic, file_size_limit: MAX_UPLOAD_BYTES }),
      signal: AbortSignal.timeout(8000),
    });
    if (!createRes.ok && isProductionStorageRequired()) {
      throw new DomainError(
        `Required Supabase Storage bucket "${cfg.bucket}" does not exist and could not be auto-provisioned (HTTP ${createRes.status}). Create it in Supabase Storage Dashboard.`,
        503,
        'STORAGE_BUCKET_MISSING'
      );
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
    if (isProductionStorageRequired()) {
      throw new DomainError(
        `Failed to verify Supabase Storage bucket "${cfg.bucket}".`,
        503,
        'STORAGE_UNAVAILABLE'
      );
    }
  }
}

export interface StoredMediaResult {
  url: string;
  filename: string;
  storagePath: string;
  mimeType: VerifiedImageMime;
  visibility: 'public' | 'private';
  provider: 'supabase_public' | 'supabase_private' | 'local_public' | 'local_encrypted';
  signedUrl?: string;
  signedExpiresAt?: string;
}

export async function storeValidatedUpload(params: {
  bytes: Buffer;
  declaredMime?: string;
  businessId?: string | null;
  visibility: 'public' | 'private';
  privateKind?: 'guest_id' | 'private_doc';
  userId?: string | null;
}): Promise<StoredMediaResult> {
  if (!params.bytes || params.bytes.byteLength === 0) {
    throw new DomainError('Empty file payload.', 400, 'EMPTY_UPLOAD');
  }
  if (params.bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new DomainError('File exceeds 5MB maximum limit.', 400, 'FILE_TOO_LARGE');
  }

  const inspected = inspectImageMagicBytes(params.bytes);
  if (!inspected) {
    throw new DomainError(
      'Invalid or unsafe image file content. Upload a valid binary PNG, JPEG, or WebP image (SVG/HTML/scripts are blocked).',
      400,
      'INVALID_FILE_CONTENT'
    );
  }

  if (params.declaredMime && params.declaredMime.startsWith('image/svg')) {
    throw new DomainError('SVG uploads are disallowed for XSS protection.', 400, 'SVG_BLOCKED');
  }

  const randomHex = crypto.randomBytes(12).toString('hex');
  const safeBiz = (params.businessId || 'public').replace(/[^a-zA-Z0-9_-]/g, '') || 'public';

  if (params.visibility === 'private') {
    if (!params.businessId || !params.userId) {
      throw new DomainError('Authenticated tenant session required for private file uploads.', 401);
    }

    const baseName = `${safeBiz}-priv-${randomHex}.${inspected.ext}`;
    const sb = getSupabaseStorageRuntimeConfig(params.privateKind === 'private_doc' ? 'private_doc' : 'guest_id');

    if (sb) {
      await ensureSupabaseBucket(sb, false);
      const objectPath = `tenant-private/${safeBiz}/${baseName}`;
      const up = await fetch(`${sb.url}/storage/v1/object/${encodeURIComponent(sb.bucket)}/${objectPath}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sb.serviceKey}`,
          apikey: sb.serviceKey,
          'Content-Type': inspected.mimeType,
          'x-upsert': 'false',
        },
        body: new Uint8Array(params.bytes),
      });
      if (!up.ok) {
        const msg = await up.text().catch(() => '');
        throw new DomainError(`Private storage upload failed (${up.status}): ${msg.slice(0, 120)}`, 502);
      }

      const ttl = 120;
      const signRes = await fetch(
        `${sb.url}/storage/v1/object/sign/${encodeURIComponent(sb.bucket)}/${objectPath}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sb.serviceKey}`,
            apikey: sb.serviceKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ expiresIn: ttl }),
        }
      );
      const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
      let signedUrl = '';
      if (signRes.ok) {
        const sj = (await signRes.json()) as { signedURL?: string; signedUrl?: string };
        const rawSigned = sj.signedURL || sj.signedUrl || '';
        signedUrl = rawSigned ? (rawSigned.startsWith('http') ? rawSigned : `${sb.url}/storage/v1${rawSigned}`) : '';
      }

      return {
        url: objectPath,
        filename: baseName,
        storagePath: objectPath,
        mimeType: inspected.mimeType,
        visibility: 'private',
        provider: 'supabase_private',
        signedUrl: signedUrl || undefined,
        signedExpiresAt: expiresAt,
      };
    }

    // Encrypted local fallback ONLY in development/test (production fails closed above)
    if (isProductionStorageRequired()) {
      throw new DomainError(
        'Production storage configuration error: Supabase private bucket storage is mandatory in production.',
        503,
        'STORAGE_NOT_CONFIGURED'
      );
    }
    const dir = path.join(getPrivateFilesRoot(), safeBiz);
    await fsp.mkdir(dir, { recursive: true });
    const encFilename = `${baseName}.enc`;
    const fullPath = path.join(dir, encFilename);
    await fsp.writeFile(fullPath, encryptBytes(params.bytes));

    const expUnix = Math.floor(Date.now() / 1000) + 120;
    const sig = createSignedResourceSignature({
      resourceId: baseName,
      businessId: safeBiz,
      userId: params.userId,
      expiresAtUnixSec: expUnix,
    });
    const signedUrl = `/api/uploads/${encodeURIComponent(baseName)}?private=1&biz=${encodeURIComponent(safeBiz)}&exp=${expUnix}&sig=${sig}`;

    return {
      url: signedUrl,
      filename: baseName,
      storagePath: `${safeBiz}/${encFilename}`,
      mimeType: inspected.mimeType,
      visibility: 'private',
      provider: 'local_encrypted',
      signedUrl,
      signedExpiresAt: new Date(expUnix * 1000).toISOString(),
    };
  }

  // Public business/menu brand asset
  const filename = `${safeBiz}-${randomHex}.${inspected.ext}`;
  const sb = getSupabaseStorageRuntimeConfig('public_asset');
  if (sb) {
    await ensureSupabaseBucket(sb, true);
    const objectPath = `assets/${filename}`;
    const up = await fetch(`${sb.url}/storage/v1/object/${encodeURIComponent(sb.bucket)}/${objectPath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sb.serviceKey}`,
        apikey: sb.serviceKey,
        'Content-Type': inspected.mimeType,
        'x-upsert': 'false',
      },
      body: new Uint8Array(params.bytes),
    });
    if (!up.ok) {
      const msg = await up.text().catch(() => '');
      throw new DomainError(`Public asset storage upload failed (${up.status}): ${msg.slice(0, 120)}`, 502);
    }
    const publicUrl = `${sb.url}/storage/v1/object/public/${encodeURIComponent(sb.bucket)}/${objectPath}`;
    return {
      url: publicUrl,
      filename,
      storagePath: objectPath,
      mimeType: inspected.mimeType,
      visibility: 'public',
      provider: 'supabase_public',
    };
  }

  if (isProductionStorageRequired()) {
    throw new DomainError(
      'Production storage configuration error: Supabase public bucket storage is mandatory in production.',
      503,
      'STORAGE_NOT_CONFIGURED'
    );
  }

  const uploadDir = getPublicUploadDir();
  await fsp.mkdir(uploadDir, { recursive: true });
  await fsp.writeFile(path.join(uploadDir, filename), params.bytes);

  return {
    url: `/api/uploads/${filename}`,
    filename,
    storagePath: filename,
    mimeType: inspected.mimeType,
    visibility: 'public',
    provider: 'local_public',
  };
}

export function isValidSafeFilename(rawName: string): boolean {
  if (!rawName || rawName.length > 180) return false;
  if (rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) return false;
  return /^[a-zA-Z0-9_-]+\.(png|jpg|jpeg|webp)$/.test(rawName);
}

export function isValidSafeMaintenanceFilename(rawName: string): boolean {
  if (!rawName || rawName.length > 180) return false;
  if (rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) return false;
  return /^[a-zA-Z0-9_-]+\.(png|jpg|jpeg|webp|pdf|mp4|webm|mov)$/.test(rawName);
}

/**
 * Inspects binary magic bytes for maintenance attachments (PNG/JPEG/WebP, PDF, MP4/MOV/WebM).
 * Strictly blocks SVG, XML, HTML, JS, or executable scripts even with spoofed MIME headers.
 */
export function inspectMaintenanceAttachmentMagicBytes(buf: Buffer): VerifiedAttachmentInspection | null {
  const img = inspectImageMagicBytes(buf);
  if (img) return { ...img, kind: 'image' };
  if (!buf || buf.byteLength < 8) return null;

  const headText = buf.subarray(0, Math.min(256, buf.byteLength)).toString('utf8').trimStart().toLowerCase();
  if (
    headText.startsWith('<svg') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<script')
  ) {
    return null;
  }

  // PDF: %PDF-
  if (buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { mimeType: 'application/pdf', ext: 'pdf', kind: 'pdf' };
  }

  // WebM / Matroska: 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mimeType: 'video/webm', ext: 'webm', kind: 'video' };
  }

  // ISO BMFF (MP4 / QuickTime MOV): box size + 'ftyp' at bytes 4..7
  if (buf.byteLength >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'qt  ') {
      return { mimeType: 'video/quicktime', ext: 'mov', kind: 'video' };
    }
    return { mimeType: 'video/mp4', ext: 'mp4', kind: 'video' };
  }

  return null;
}

async function storeValidatedPrivateFolderAttachment(params: {
  bytes: Buffer;
  declaredMime?: string;
  scopeId: string;
  userId: string;
  folder: 'maintenance' | 'support' | 'verification';
  tag: 'mnt' | 'sup' | 'kyc';
  authErrorMessage: string;
  allowVideo?: boolean;
}): Promise<{
  filename: string;
  storagePath: string;
  mimeType: VerifiedAttachmentMime;
  ext: string;
  kind: 'image' | 'pdf' | 'video';
  sizeBytes: number;
  provider: 'supabase_private' | 'local_encrypted';
}> {
  if (!params.scopeId || !params.userId) {
    throw new DomainError(params.authErrorMessage, 401);
  }
  if (!params.bytes || params.bytes.byteLength === 0) {
    throw new DomainError('Empty file payload.', 400, 'EMPTY_UPLOAD');
  }

  if (params.declaredMime && params.declaredMime.startsWith('image/svg')) {
    throw new DomainError('SVG uploads are disallowed for security protection.', 400, 'SVG_BLOCKED');
  }

  const inspected = inspectMaintenanceAttachmentMagicBytes(params.bytes);
  if (!inspected || (!params.allowVideo && inspected.kind === 'video')) {
    throw new DomainError(
      params.allowVideo
        ? 'Unsupported or unsafe file format. Allowed formats: PNG, JPEG, WebP photos; PDF documents; MP4, WebM, MOV videos.'
        : 'Unsupported or unsafe file format. Allowed formats: PNG, JPEG, WebP screenshots/photos and PDF documents.',
      400,
      'INVALID_FILE_CONTENT'
    );
  }

  const maxLimit =
    inspected.kind === 'video'
      ? MAX_VIDEO_UPLOAD_BYTES
      : inspected.kind === 'pdf'
        ? MAX_PDF_UPLOAD_BYTES
        : MAX_UPLOAD_BYTES;
  if (params.bytes.byteLength > maxLimit) {
    throw new DomainError(
      `File exceeds maximum size limit (${Math.round(maxLimit / (1024 * 1024))}MB for ${inspected.kind}).`,
      400,
      'FILE_TOO_LARGE'
    );
  }

  const safeScope = params.scopeId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeScope || safeScope !== params.scopeId) {
    throw new DomainError('Invalid storage scope identifier.', 400);
  }
  const randomHex = crypto.randomBytes(12).toString('hex');
  const filename = `${safeScope}-${params.tag}-${randomHex}.${inspected.ext}`;

  const sb = getSupabaseStorageRuntimeConfig('private_doc');
  if (sb) {
    await ensureSupabaseBucket(sb, false);
    const objectPath = `tenant-private/${safeScope}/${params.folder}/${filename}`;
    const up = await fetch(`${sb.url}/storage/v1/object/${encodeURIComponent(sb.bucket)}/${objectPath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sb.serviceKey}`,
        apikey: sb.serviceKey,
        'Content-Type': inspected.mimeType,
        'x-upsert': 'false',
      },
      body: new Uint8Array(params.bytes),
    });
    if (!up.ok) {
      const msg = await up.text().catch(() => '');
      throw new DomainError(`Private ${params.folder} storage upload failed (${up.status}): ${msg.slice(0, 120)}`, 502);
    }
    return {
      filename,
      storagePath: objectPath,
      mimeType: inspected.mimeType,
      ext: inspected.ext,
      kind: inspected.kind,
      sizeBytes: params.bytes.byteLength,
      provider: 'supabase_private',
    };
  }

  if (isProductionStorageRequired()) {
    throw new DomainError(
      'Production storage configuration error: Supabase private bucket storage is mandatory in production.',
      503,
      'STORAGE_NOT_CONFIGURED'
    );
  }

  const dir = path.join(getPrivateFilesRoot(), safeScope, params.folder);
  await fsp.mkdir(dir, { recursive: true });
  const encFilename = `${filename}.enc`;
  await fsp.writeFile(path.join(dir, encFilename), encryptBytes(params.bytes));
  return {
    filename,
    storagePath: `${safeScope}/${params.folder}/${encFilename}`,
    mimeType: inspected.mimeType,
    ext: inspected.ext,
    kind: inspected.kind,
    sizeBytes: params.bytes.byteLength,
    provider: 'local_encrypted',
  };
}

async function readPrivateFolderAttachmentBytes(
  scopeId: string,
  folder: 'maintenance' | 'support' | 'verification',
  storedPathOrFilename: string
): Promise<{ bytes: Buffer; mimeType: VerifiedAttachmentMime } | null> {
  const filename = path.posix.basename(String(storedPathOrFilename || '').replace(/\\/g, '/')).replace(/\.enc$/i, '');
  if (!isValidSafeMaintenanceFilename(filename)) return null;
  const safeScope = scopeId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeScope || safeScope !== scopeId) return null;

  const sbPrimary = getSupabaseStorageRuntimeConfig('private_doc');
  const sbGuest = getSupabaseStorageRuntimeConfig('guest_id');
  const bucketsToCheck = [sbPrimary, sbGuest].filter(
    (item, idx, arr): item is NonNullable<typeof item> =>
      Boolean(item) && arr.findIndex((other) => other?.bucket === item?.bucket) === idx
  );
  for (const sb of bucketsToCheck) {
    const objectPath = `tenant-private/${safeScope}/${folder}/${filename}`;
    const res = await fetch(
      `${sb.url}/storage/v1/object/authenticated/${encodeURIComponent(sb.bucket)}/${objectPath}`,
      { headers: { Authorization: `Bearer ${sb.serviceKey}`, apikey: sb.serviceKey } }
    );
    if (res.ok) {
      const data = Buffer.from(await res.arrayBuffer());
      const checked = inspectMaintenanceAttachmentMagicBytes(data);
      if (checked) return { bytes: data, mimeType: checked.mimeType };
    }
  }
  if (bucketsToCheck.length > 0 && isProductionStorageRequired()) return null;

  const root = getPrivateFilesRoot();
  const resolved = path.resolve(root, safeScope, folder, `${filename}.enc`);
  if (!resolved.startsWith(root)) return null;
  if (!fs.existsSync(resolved)) return null;

  const raw = await fsp.readFile(resolved);
  const plain = decryptBytes(raw);
  if (!plain) return null;
  const checked = inspectMaintenanceAttachmentMagicBytes(plain);
  if (!checked) return null;
  return { bytes: plain, mimeType: checked.mimeType };
}

export function storeValidatedMaintenanceAttachment(params: {
  bytes: Buffer;
  declaredMime?: string;
  businessId: string;
  userId: string;
}) {
  return storeValidatedPrivateFolderAttachment({
    bytes: params.bytes,
    declaredMime: params.declaredMime,
    scopeId: params.businessId,
    userId: params.userId,
    folder: 'maintenance',
    tag: 'mnt',
    authErrorMessage: 'Authenticated tenant session required to upload maintenance attachments.',
    allowVideo: true,
  });
}

export function readMaintenanceAttachmentBytes(businessId: string, filename: string) {
  return readPrivateFolderAttachmentBytes(businessId, 'maintenance', filename);
}

export function storeValidatedSupportAttachment(params: {
  bytes: Buffer;
  declaredMime?: string;
  scopeId: string;
  userId: string;
}) {
  return storeValidatedPrivateFolderAttachment({
    bytes: params.bytes,
    declaredMime: params.declaredMime,
    scopeId: params.scopeId,
    userId: params.userId,
    folder: 'support',
    tag: 'sup',
    authErrorMessage: 'Authenticated session required to upload support attachments.',
    allowVideo: false,
  });
}

export function readSupportAttachmentBytes(scopeId: string, storedPathOrFilename: string) {
  return readPrivateFolderAttachmentBytes(scopeId, 'support', storedPathOrFilename);
}

export function storeValidatedVerificationDocument(params: {
  bytes: Buffer;
  declaredMime?: string;
  businessId: string;
  userId: string;
}) {
  return storeValidatedPrivateFolderAttachment({
    bytes: params.bytes,
    declaredMime: params.declaredMime,
    scopeId: params.businessId,
    userId: params.userId,
    folder: 'verification',
    tag: 'kyc',
    authErrorMessage: 'Authenticated business session required to upload verification documents.',
    allowVideo: false,
  });
}

export function readVerificationDocumentBytes(businessId: string, storedPathOrFilename: string) {
  return readPrivateFolderAttachmentBytes(businessId, 'verification', storedPathOrFilename);
}

export function mintPrivateFileSignedUrl(params: {
  filename: string;
  businessId: string;
  userId: string;
  ttlSeconds?: number;
}): { signedUrl: string; expiresAt: string } {
  const ttl = Math.min(300, Math.max(30, params.ttlSeconds ?? 120));
  const expUnix = Math.floor(Date.now() / 1000) + ttl;
  const sig = createSignedResourceSignature({
    resourceId: params.filename,
    businessId: params.businessId,
    userId: params.userId,
    expiresAtUnixSec: expUnix,
  });
  return {
    signedUrl: `/api/uploads/${encodeURIComponent(params.filename)}?private=1&biz=${encodeURIComponent(params.businessId)}&exp=${expUnix}&sig=${sig}`,
    expiresAt: new Date(expUnix * 1000).toISOString(),
  };
}

export function verifyPrivateFileSignedParams(params: {
  filename: string;
  businessId: string;
  userId: string;
  expUnix: number;
  sig: string;
}): boolean {
  return verifySignedResourceSignature({
    resourceId: params.filename,
    businessId: params.businessId,
    userId: params.userId,
    expiresAtUnixSec: params.expUnix,
    signature: params.sig,
  });
}

export async function readPublicOrMigratedAssetBytes(filename: string): Promise<{
  bytes: Buffer;
  mimeType: VerifiedImageMime;
} | null> {
  if (!isValidSafeFilename(filename)) return null;

  const uploadDir = getPublicUploadDir();
  const fullPath = path.resolve(uploadDir, filename);
  if (!fullPath.startsWith(uploadDir)) return null;

  if (fs.existsSync(fullPath)) {
    const data = await fsp.readFile(fullPath);
    const checked = inspectImageMagicBytes(data);
    if (!checked) return null;
    return { bytes: data, mimeType: checked.mimeType };
  }

  // Fallback for previously stored /api/uploads/<file> references migrated to Supabase Storage
  const sb = getSupabaseStorageRuntimeConfig('public_asset');
  if (sb) {
    try {
      const resp = await fetch(
        `${sb.url}/storage/v1/object/public/${encodeURIComponent(sb.bucket)}/assets/${encodeURIComponent(filename)}`
      );
      if (resp.ok) {
        const data = Buffer.from(await resp.arrayBuffer());
        const checked = inspectImageMagicBytes(data);
        if (checked) return { bytes: data, mimeType: checked.mimeType };
      }
    } catch {
      // fall through to null
    }
  }

  return null;
}

export async function readEncryptedPrivateFileBytes(
  businessId: string,
  filename: string
): Promise<{ bytes: Buffer; mimeType: VerifiedImageMime } | null> {
  if (!isValidSafeFilename(filename)) return null;
  const safeBiz = businessId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeBiz || safeBiz !== businessId) return null;

  const sbPrimary = getSupabaseStorageRuntimeConfig('private_doc');
  const sbGuest = getSupabaseStorageRuntimeConfig('guest_id');
  const bucketsToCheck = [sbPrimary, sbGuest].filter(
    (item, idx, arr): item is NonNullable<typeof item> =>
      Boolean(item) && arr.findIndex((other) => other?.bucket === item?.bucket) === idx
  );
  for (const sb of bucketsToCheck) {
    const objectPath = `tenant-private/${safeBiz}/${filename}`;
    const res = await fetch(
      `${sb.url}/storage/v1/object/authenticated/${encodeURIComponent(sb.bucket)}/${objectPath}`,
      { headers: { Authorization: `Bearer ${sb.serviceKey}`, apikey: sb.serviceKey } }
    );
    if (res.ok) {
      const data = Buffer.from(await res.arrayBuffer());
      const checked = inspectImageMagicBytes(data);
      if (checked) return { bytes: data, mimeType: checked.mimeType };
    }
  }
  if (bucketsToCheck.length > 0 && isProductionStorageRequired()) return null;

  const root = getPrivateFilesRoot();
  const resolved = path.resolve(root, safeBiz, `${filename}.enc`);
  if (!resolved.startsWith(root)) return null;
  if (!fs.existsSync(resolved)) return null;

  const raw = await fsp.readFile(resolved);
  const plain = decryptBytes(raw);
  if (!plain) return null;
  const checked = inspectImageMagicBytes(plain);
  if (!checked) return null;
  return { bytes: plain, mimeType: checked.mimeType };
}

/**
 * Migrates legacy local assets from `data/uploads/` to the persistent Supabase Storage public bucket.
 */
export async function migrateLocalUploadsToSupabase(): Promise<{
  migrated: number;
  skipped: number;
  errors: string[];
}> {
  const sb = getSupabaseStorageRuntimeConfig('public_asset');
  if (!sb) {
    throw new DomainError(
      'Cannot migrate local uploads: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are not configured.',
      400,
      'STORAGE_NOT_CONFIGURED'
    );
  }
  await ensureSupabaseBucket(sb, true);
  const dir = getPublicUploadDir();
  if (!fs.existsSync(dir)) return { migrated: 0, skipped: 0, errors: [] };

  const files = await fsp.readdir(dir);
  let migrated = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const name of files) {
    if (!isValidSafeFilename(name)) {
      skipped += 1;
      continue;
    }
    try {
      const buf = await fsp.readFile(path.join(dir, name));
      const checked = inspectImageMagicBytes(buf);
      if (!checked) {
        skipped += 1;
        continue;
      }
      const res = await fetch(
        `${sb.url}/storage/v1/object/${encodeURIComponent(sb.bucket)}/assets/${encodeURIComponent(name)}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sb.serviceKey}`,
            apikey: sb.serviceKey,
            'Content-Type': checked.mimeType,
            'x-upsert': 'true',
          },
          body: new Uint8Array(buf),
        }
      );
      if (res.ok) migrated += 1;
      else errors.push(`${name}: HTTP ${res.status}`);
    } catch (e) {
      errors.push(`${name}: ${e instanceof Error ? e.message : 'upload failed'}`);
    }
  }
  return { migrated, skipped, errors };
}
