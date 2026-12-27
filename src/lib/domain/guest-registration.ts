import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withCustomerTransaction } from '@/lib/db/client';
import {
  createSignedResourceSignature,
  decryptBytes,
  decryptSecret,
  encryptBytes,
  encryptSecret,
} from '@/lib/auth/crypto';
import {
  DomainError,
  MAX_GUEST_ID_BASE64_CHARS,
  MAX_GUEST_ID_UPLOAD_BYTES,
  MAX_GUEST_ID_UPLOAD_LABEL,
  safeJsonParse,
} from '@/lib/utils/format';
import { inspectMaintenanceAttachmentMagicBytes } from '@/lib/storage/media';
import { recordAuditLog } from './audit';
import { findExistingCustomerByPhoneForBusiness, normalizePhone, validateAndNormalizePhone } from './customers';
import {
  DEFAULT_GUEST_REGISTRATION_CONFIG_CLIENT,
  DocumentExpiryStatus,
  evaluateDocumentExpiry,
  ExpiredDocumentPolicy,
  GuestFieldRequirement,
  GuestIdRequirementMode,
  GuestIdType,
  GuestRegistrationConfig,
  parseStrictCalendarDate,
  validateNinFormat,
} from './guest-registration-types';

export type {
  DocumentExpiryStatus,
  ExpiredDocumentPolicy,
  GuestFieldRequirement,
  GuestIdRequirementMode,
  GuestIdType,
  GuestRegistrationConfig,
};

export const GUEST_ID_TYPE_LABELS: Record<Exclude<GuestIdType, ''>, string> = {
  nin: 'National Identification Number (NIN)',
  drivers_licence: "Driver's Licence",
  international_passport: 'International Passport',
  other_government_id: 'Other Government-Issued Identification',
};

export const DEFAULT_GUEST_REGISTRATION_CONFIG: GuestRegistrationConfig =
  DEFAULT_GUEST_REGISTRATION_CONFIG_CLIENT;

const VALID_FIELD_MODES = new Set<GuestFieldRequirement>(['hidden', 'optional', 'required']);
const VALID_ID_MODES = new Set<GuestIdRequirementMode>([
  'hidden',
  'optional_at_booking',
  'required_at_booking',
  'required_at_checkin',
]);
const VALID_EXPIRY_POLICIES = new Set<ExpiredDocumentPolicy>(['warn', 'block_booking', 'block_checkin']);

export function normalizeGuestRegistrationConfig(raw: unknown): GuestRegistrationConfig {
  const parsed =
    typeof raw === 'string'
      ? safeJsonParse<Partial<GuestRegistrationConfig>>(raw, {})
      : ((raw || {}) as Partial<GuestRegistrationConfig>);

  const f = (parsed.fields || {}) as Partial<GuestRegistrationConfig['fields']>;
  const pickField = (
    val: unknown,
    fallback: GuestFieldRequirement = 'optional'
  ): GuestFieldRequirement =>
    typeof val === 'string' && VALID_FIELD_MODES.has(val as GuestFieldRequirement)
      ? (val as GuestFieldRequirement)
      : fallback;

  const idMode =
    typeof parsed.idRequirementMode === 'string' &&
    VALID_ID_MODES.has(parsed.idRequirementMode as GuestIdRequirementMode)
      ? (parsed.idRequirementMode as GuestIdRequirementMode)
      : DEFAULT_GUEST_REGISTRATION_CONFIG.idRequirementMode;

  const expiredPolicy =
    typeof parsed.expiredDocumentPolicy === 'string' &&
    VALID_EXPIRY_POLICIES.has(parsed.expiredDocumentPolicy as ExpiredDocumentPolicy)
      ? (parsed.expiredDocumentPolicy as ExpiredDocumentPolicy)
      : DEFAULT_GUEST_REGISTRATION_CONFIG.expiredDocumentPolicy;

  const retention = Number(parsed.idRetentionDays);
  const safeRetention =
    Number.isFinite(retention) && retention >= 7 && retention <= 3650
      ? Math.round(retention)
      : DEFAULT_GUEST_REGISTRATION_CONFIG.idRetentionDays;

  return {
    fields: {
      email: pickField(f.email, 'optional'),
      address: pickField(f.address, 'optional'),
      city: pickField(f.city, 'optional'),
      stateRegion: pickField(f.stateRegion, 'optional'),
      country: pickField(f.country, 'optional'),
      nationality: pickField(f.nationality, 'optional'),
      dateOfBirth: pickField(f.dateOfBirth, 'optional'),
      gender: pickField(f.gender, 'optional'),
    },
    idRequirementMode: idMode,
    expiredDocumentPolicy: expiredPolicy,
    collectIdDocumentImage: Boolean(parsed.collectIdDocumentImage),
    idRetentionDays: safeRetention,
    privacyNoticeText:
      typeof parsed.privacyNoticeText === 'string' && parsed.privacyNoticeText.trim()
        ? parsed.privacyNoticeText.trim()
        : DEFAULT_GUEST_REGISTRATION_CONFIG.privacyNoticeText,
  };
}

export interface GuestRegistrationInput {
  fullName: string;
  phone: string;
  email?: string;
  address?: string;
  city?: string;
  stateRegion?: string;
  country?: string;
  nationality?: string;
  dateOfBirth?: string;
  gender?: string;
  idType?: GuestIdType | string;
  idNumber?: string;
  idIssuingCountry?: string;
  idExpiryDate?: string;
  idDocumentDataUrl?: string;
  privacyConsent?: boolean;
}

export interface ValidatedGuestRegistration {
  fullName: string;
  phone: string;
  phoneNormalized: string;
  email: string;
  address: string;
  city: string;
  stateRegion: string;
  country: string;
  nationality: string;
  dateOfBirth: string;
  gender: string;
  idType: GuestIdType;
  idNumber: string;
  idIssuingCountry: string;
  idExpiryDate: string;
  idExpiryStatus: DocumentExpiryStatus;
  expiryWarning?: string;
  idDocumentDataUrl: string;
  privacyConsent: boolean;
}

export function maskIdNumber(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (clean.length <= 4) return '*'.repeat(clean.length);
  return `${'*'.repeat(Math.max(4, clean.length - 4))}${clean.slice(-4)}`;
}

export async function getBusinessGuestRegistrationConfig(
  db: DbClient,
  businessId: string
): Promise<GuestRegistrationConfig> {
  const row = (await db
    .prepare(`SELECT guest_registration_config_json FROM business_profiles WHERE business_id = ?`)
    .get(businessId)) as { guest_registration_config_json?: string } | undefined;
  return normalizeGuestRegistrationConfig(row?.guest_registration_config_json);
}

export function validateGuestRegistrationInput(
  config: GuestRegistrationConfig,
  raw: Partial<GuestRegistrationInput>,
  stage: 'booking' | 'checkin' = 'booking',
  options?: { checkInDate?: string; todayOverride?: string }
):
  | { valid: true; data: ValidatedGuestRegistration }
  | { valid: false; error: string; fieldErrors: Record<string, string> } {
  const fieldErrors: Record<string, string> = {};

  const fullName = String(raw.fullName || '').trim();
  if (!fullName || fullName.length < 2) {
    fieldErrors.fullName = 'Guest full name is required (minimum 2 characters).';
  }

  const phoneCheck = validateAndNormalizePhone(String(raw.phone || ''));
  if (!phoneCheck.valid) {
    fieldErrors.phone = phoneCheck.error || 'Valid phone number is required.';
  }

  const email = String(raw.email || '').trim().toLowerCase();
  const address = String(raw.address || '').trim();
  const city = String(raw.city || '').trim();
  const stateRegion = String(raw.stateRegion || '').trim();
  const country = String(raw.country || '').trim();
  const nationality = String(raw.nationality || '').trim();
  const dateOfBirth = String(raw.dateOfBirth || '').trim();
  const gender = String(raw.gender || '').trim();

  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    fieldErrors.email = 'Enter a valid email address.';
  }

  const checkConfiguredRequired = (
    key: keyof GuestRegistrationConfig['fields'],
    value: string,
    label: string
  ) => {
    if (config.fields[key] === 'required' && !value) {
      fieldErrors[key] = `${label} is required by this hotel.`;
    }
  };

  checkConfiguredRequired('email', email, 'Email address');
  checkConfiguredRequired('address', address, 'Residential address');
  checkConfiguredRequired('city', city, 'City');
  checkConfiguredRequired('stateRegion', stateRegion, 'State or region');
  checkConfiguredRequired('country', country, 'Country of residence');
  checkConfiguredRequired('nationality', nationality, 'Nationality');
  checkConfiguredRequired('dateOfBirth', dateOfBirth, 'Date of birth');
  checkConfiguredRequired('gender', gender, 'Gender');

  if (dateOfBirth && !parseStrictCalendarDate(dateOfBirth)) {
    fieldErrors.dateOfBirth = 'Date of birth must be a valid calendar date (YYYY-MM-DD).';
  }

  const idType = String(raw.idType || '').trim() as GuestIdType;
  let idNumber = String(raw.idNumber || '').trim();
  const idIssuingCountry = String(raw.idIssuingCountry || '').trim();
  const idExpiryDate = String(raw.idExpiryDate || '').trim();
  const idDocumentDataUrl = String(raw.idDocumentDataUrl || '').trim();
  const privacyConsent = Boolean(raw.privacyConsent);

  const validTypes = new Set<string>([
    '',
    'nin',
    'drivers_licence',
    'international_passport',
    'other_government_id',
  ]);
  if (!validTypes.has(idType)) {
    fieldErrors.idType = 'Unsupported identification type selected.';
  }

  const idRequiredNow =
    (stage === 'booking' && config.idRequirementMode === 'required_at_booking') ||
    (stage === 'checkin' &&
      (config.idRequirementMode === 'required_at_checkin' ||
        config.idRequirementMode === 'required_at_booking'));

  if (idRequiredNow && config.idRequirementMode !== 'hidden') {
    if (!idType) {
      fieldErrors.idType = 'Identification type is required by this hotel.';
    }
    if (!idNumber) {
      fieldErrors.idNumber = 'Identification number is required by this hotel.';
    }
  }

  if (idType && idNumber) {
    if (idType === 'nin') {
      const ninRes = validateNinFormat(idNumber);
      if (!ninRes.valid) {
        fieldErrors.idNumber = ninRes.error || 'Invalid NIN format.';
      } else {
        idNumber = ninRes.normalized;
      }
    } else if (idNumber.length < 5) {
      fieldErrors.idNumber = 'Identification number must be at least 5 characters.';
    }

    if (idType === 'international_passport' && !idIssuingCountry) {
      fieldErrors.idIssuingCountry = 'Issuing country is required for an International Passport.';
    }
  } else if (idType && !idNumber && !idRequiredNow) {
    fieldErrors.idNumber = 'Enter the identification number or clear the identification type.';
  } else if (!idType && idNumber) {
    fieldErrors.idType = 'Please select an identification type.';
  }

  const expiryEval = evaluateDocumentExpiry(idExpiryDate, options?.checkInDate, options?.todayOverride);
  if (expiryEval.status === 'invalid_date') {
    fieldErrors.idExpiryDate = expiryEval.warning || 'Invalid document expiry date (YYYY-MM-DD).';
  } else if (
    idType &&
    idType !== 'nin' &&
    expiryEval.status === 'expired' &&
    ((stage === 'booking' && config.expiredDocumentPolicy === 'block_booking') ||
      (stage === 'checkin' &&
        (config.expiredDocumentPolicy === 'block_checkin' ||
          config.expiredDocumentPolicy === 'block_booking')))
  ) {
    fieldErrors.idExpiryDate =
      expiryEval.warning || 'Expired identification documents are blocked by this hotel policy.';
  } else if (
    idType &&
    idType !== 'nin' &&
    expiryEval.status === 'expiring_before_checkin' &&
    stage === 'checkin' &&
    (config.expiredDocumentPolicy === 'block_checkin' || config.expiredDocumentPolicy === 'block_booking')
  ) {
    fieldErrors.idExpiryDate = expiryEval.warning || 'Document expires before check-in.';
  }

  if (idDocumentDataUrl && !privacyConsent) {
    fieldErrors.privacyConsent =
      'Please confirm guest privacy consent before uploading an identification document image.';
  } else if (idDocumentDataUrl) {
    const docMatch = /^data:(image\/(?:jpeg|jpg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/i.exec(
      idDocumentDataUrl.trim()
    );
    if (!docMatch) {
      fieldErrors.idDocumentDataUrl = 'Invalid ID document format. Upload a JPEG, PNG, WebP image or PDF.';
    } else if (docMatch[2].length > MAX_GUEST_ID_BASE64_CHARS) {
      fieldErrors.idDocumentDataUrl = `ID document file must not exceed ${MAX_GUEST_ID_UPLOAD_LABEL}.`;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    const firstMsg = Object.values(fieldErrors)[0] || 'Please complete the required guest details.';
    return { valid: false, error: firstMsg, fieldErrors };
  }

  return {
    valid: true,
    data: {
      fullName,
      phone: phoneCheck.normalized,
      phoneNormalized: phoneCheck.normalized,
      email,
      address,
      city,
      stateRegion,
      country,
      nationality,
      dateOfBirth,
      gender,
      idType,
      idNumber,
      idIssuingCountry,
      idExpiryDate,
      idExpiryStatus: idType === 'nin' ? 'not_provided' : expiryEval.status,
      expiryWarning: expiryEval.warning,
      idDocumentDataUrl,
      privacyConsent: privacyConsent || Boolean(idNumber),
    },
  };
}

// ---------------------------------------------------------------------------
// Private ID Storage (Supabase Private Bucket OR Encrypted Local Store)
// ---------------------------------------------------------------------------

function getSupabaseStorageConfig(): { url: string; serviceKey: string; bucket: string } | null {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/$/, '');
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const bucket = (process.env.GUEST_ID_STORAGE_BUCKET || 'guest-ids-private').trim();
  const isProd =
    process.env.NODE_ENV === 'production' &&
    process.env.NEXT_PHASE !== 'phase-production-build';

  const missingOrPlaceholder =
    !url ||
    !serviceKey ||
    url.includes('[YOUR-') ||
    serviceKey.startsWith('paste-') ||
    serviceKey.startsWith('replace-');

  if (missingOrPlaceholder) {
    if (isProd) {
      throw new DomainError(
        'Production storage configuration error: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured for private Supabase guest ID storage. Local disk fallback is disabled in production.',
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

function getPrivateStorageRoot(): string {
  return path.resolve(process.cwd(), '.private_storage', 'guest_ids');
}

async function ensurePrivateSupabaseBucket(cfg: { url: string; serviceKey: string; bucket: string }) {
  try {
    const check = await fetch(`${cfg.url}/storage/v1/bucket/${encodeURIComponent(cfg.bucket)}`, {
      headers: { Authorization: `Bearer ${cfg.serviceKey}`, apikey: cfg.serviceKey },
    });
    if (check.ok) return;
    await fetch(`${cfg.url}/storage/v1/bucket`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.serviceKey}`,
        apikey: cfg.serviceKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: cfg.bucket, name: cfg.bucket, public: false }),
    });
  } catch {
    // Non-fatal pre-check; upload step handles errors explicitly
  }
}

export async function saveGuestIdDocumentToPrivateStorage(
  businessId: string,
  dataUrl: string
): Promise<{ storagePath: string; mimeType: string; provider: 'supabase_private' | 'local_encrypted' }> {
  const match = /^data:(image\/(?:jpeg|jpg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/i.exec(
    dataUrl.trim()
  );
  if (!match) {
    throw new DomainError(
      'Invalid ID document format. Upload a JPEG, PNG, WebP image or PDF.',
      400,
      'INVALID_ID_DOCUMENT'
    );
  }
  const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const base64Payload = match[2];
  // Enforce the 3 MB binary cap BEFORE decoding Base64 into memory
  if (!base64Payload || base64Payload.length > MAX_GUEST_ID_BASE64_CHARS) {
    throw new DomainError(`ID document file must not exceed ${MAX_GUEST_ID_UPLOAD_LABEL}.`, 400, 'ID_DOCUMENT_TOO_LARGE');
  }
  const buf = Buffer.from(base64Payload, 'base64');
  if (buf.byteLength === 0) {
    throw new DomainError('Empty ID document payload.', 400, 'EMPTY_ID_DOCUMENT');
  }
  if (buf.byteLength > MAX_GUEST_ID_UPLOAD_BYTES) {
    throw new DomainError(`ID document file must not exceed ${MAX_GUEST_ID_UPLOAD_LABEL}.`, 400, 'ID_DOCUMENT_TOO_LARGE');
  }
  const inspected = inspectMaintenanceAttachmentMagicBytes(buf);
  if (!inspected || inspected.mimeType !== mimeType) {
    throw new DomainError(
      'Invalid or unsafe ID document content. Upload a valid binary JPEG, PNG, WebP image or PDF.',
      400,
      'INVALID_ID_DOCUMENT'
    );
  }

  const ext =
    mimeType === 'application/pdf'
      ? 'pdf'
      : mimeType === 'image/png'
        ? 'png'
        : mimeType === 'image/webp'
          ? 'webp'
          : 'jpg';

  const safeBiz = businessId.replace(/[^a-zA-Z0-9_-]/g, '');
  const objectRelPath = `${safeBiz}/gid_${crypto.randomUUID()}.${ext}`;

  const sb = getSupabaseStorageConfig();
  if (sb) {
    await ensurePrivateSupabaseBucket(sb);
    const upRes = await fetch(
      `${sb.url}/storage/v1/object/${encodeURIComponent(sb.bucket)}/${objectRelPath}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sb.serviceKey}`,
          apikey: sb.serviceKey,
          'Content-Type': mimeType,
          'x-upsert': 'true',
        },
        body: new Uint8Array(buf),
      }
    );
    if (!upRes.ok) {
      throw new DomainError('Failed to store identification document in private storage.', 502);
    }
    return { storagePath: objectRelPath, mimeType, provider: 'supabase_private' };
  }

  if (process.env.NODE_ENV === 'production' && process.env.NEXT_PHASE !== 'phase-production-build') {
    throw new DomainError(
      'Production storage configuration error: Private Supabase Storage is required for guest ID scans in production.',
      503,
      'STORAGE_NOT_CONFIGURED'
    );
  }

  const root = getPrivateStorageRoot();
  const dir = path.join(root, safeBiz);
  fs.mkdirSync(dir, { recursive: true });
  const encName = `${path.basename(objectRelPath)}.enc`;
  const fullPath = path.join(dir, encName);
  fs.writeFileSync(fullPath, encryptBytes(buf));
  return {
    storagePath: path.join(safeBiz, encName),
    mimeType,
    provider: 'local_encrypted',
  };
}

export async function readPrivateGuestIdDocument(
  storagePath: string,
  provider: string = 'local_encrypted'
): Promise<Buffer | null> {
  if (!storagePath || storagePath.includes('..')) return null;

  if (provider === 'supabase_private') {
    const sb = getSupabaseStorageConfig();
    if (!sb) return null;
    const res = await fetch(
      `${sb.url}/storage/v1/object/authenticated/${encodeURIComponent(sb.bucket)}/${storagePath.replace(/\\/g, '/')}`,
      { headers: { Authorization: `Bearer ${sb.serviceKey}`, apikey: sb.serviceKey } }
    );
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  }

  if (process.env.NODE_ENV === 'production' && process.env.NEXT_PHASE !== 'phase-production-build') {
    throw new DomainError(
      'Production storage configuration error: Private Supabase Storage is required for guest ID scans in production.',
      503,
      'STORAGE_NOT_CONFIGURED'
    );
  }

  const root = getPrivateStorageRoot();
  const resolved = path.resolve(root, storagePath);
  if (!resolved.startsWith(root)) return null;
  if (!fs.existsSync(resolved)) return null;
  const rawBytes = fs.readFileSync(resolved);
  if (rawBytes.byteLength >= 4 && rawBytes.subarray(0, 4).toString('ascii') === 'HOS1') {
    return decryptBytes(rawBytes);
  }
  return rawBytes;
}

export async function createShortLivedGuestDocumentSignedUrl(params: {
  registrationId: string;
  businessId: string;
  userId: string;
  storagePath: string;
  provider: string;
  expiresInSeconds?: number;
}): Promise<{ signedUrl: string; expiresAt: string }> {
  const ttl = Math.min(300, Math.max(30, params.expiresInSeconds ?? 120));
  const expUnix = Math.floor(Date.now() / 1000) + ttl;
  const expiresAt = new Date(expUnix * 1000).toISOString();

  if (params.provider === 'supabase_private') {
    const sb = getSupabaseStorageConfig();
    if (sb) {
      const signRes = await fetch(
        `${sb.url}/storage/v1/object/sign/${encodeURIComponent(sb.bucket)}/${params.storagePath.replace(/\\/g, '/')}`,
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
      if (signRes.ok) {
        const signJson = (await signRes.json()) as { signedURL?: string; signedUrl?: string };
        const rawSigned = signJson.signedURL || signJson.signedUrl || '';
        if (rawSigned) {
          const abs = rawSigned.startsWith('http') ? rawSigned : `${sb.url}/storage/v1${rawSigned}`;
          return { signedUrl: abs, expiresAt };
        }
      }
    }
  }

  const sig = createSignedResourceSignature({
    resourceId: params.registrationId,
    businessId: params.businessId,
    userId: params.userId,
    expiresAtUnixSec: expUnix,
  });
  return {
    signedUrl: `/api/staff/reception/guest-id/${encodeURIComponent(params.registrationId)}?download=1&exp=${expUnix}&sig=${sig}`,
    expiresAt,
  };
}

export async function deletePrivateGuestIdDocument(
  storagePath: string,
  provider: string = 'local_encrypted'
): Promise<{ deleted: boolean; error?: string }> {
  if (!storagePath || storagePath.includes('..')) {
    return { deleted: true };
  }

  if (provider === 'supabase_private') {
    const sb = getSupabaseStorageConfig();
    if (!sb) {
      return { deleted: false, error: 'Supabase service credentials unavailable to delete private bucket object' };
    }
    try {
      const res = await fetch(
        `${sb.url}/storage/v1/object/${encodeURIComponent(sb.bucket)}/${storagePath.replace(/\\/g, '/')}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${sb.serviceKey}`, apikey: sb.serviceKey },
        }
      );
      if (!res.ok && res.status !== 404) {
        return { deleted: false, error: `Supabase storage DELETE HTTP ${res.status}` };
      }
      return { deleted: true };
    } catch (err) {
      return { deleted: false, error: err instanceof Error ? err.message : 'Storage delete error' };
    }
  }

  if (process.env.NODE_ENV === 'production' && process.env.NEXT_PHASE !== 'phase-production-build') {
    return {
      deleted: false,
      error: 'Legacy local file cannot be purged in stateless production runtime.',
    };
  }

  const root = getPrivateStorageRoot();
  const resolved = path.resolve(root, storagePath);
  if (!resolved.startsWith(root)) {
    return { deleted: false, error: 'Invalid private storage path' };
  }
  if (fs.existsSync(resolved)) {
    fs.rmSync(resolved, { force: true });
  }
  return { deleted: true };
}

// ---------------------------------------------------------------------------
// Reservation Guest Registration Save, Retrieval & Idempotent Purge
// ---------------------------------------------------------------------------

export async function saveGuestRegistrationForReservation(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    reservationId: string;
    customerId?: string | null;
    checkOutDate: string;
    retentionDays: number;
    guest: ValidatedGuestRegistration;
    verifiedAtCheckIn?: boolean;
    actorUserId?: string | null;
    actorName: string;
  }
): Promise<{ registrationId: string; customerId: string; hasIdOnFile: boolean }> {
  const g = params.guest;
  let customerId = params.customerId || null;
  let matchedCustomerRow:
    | { id: string; phone_normalized?: string; business_id?: string | null; user_id?: string | null }
    | undefined;

  if (customerId) {
    const passedRow = (await db
      .prepare(`SELECT id, phone_normalized, business_id, user_id FROM customers WHERE id = ?`)
      .get(customerId)) as
      | { id: string; phone_normalized?: string; business_id?: string | null; user_id?: string | null }
      | undefined;
    const passedPhone = normalizePhone(passedRow?.phone_normalized || '');
    if (passedPhone && passedPhone !== g.phoneNormalized) {
      customerId = null;
    } else if (passedRow) {
      matchedCustomerRow = passedRow;
    }
  }

  if (!customerId) {
    const existing = await findExistingCustomerByPhoneForBusiness(db, params.businessId, g.phoneNormalized);
    if (existing) {
      customerId = String(existing.id);
      matchedCustomerRow = {
        id: customerId,
        phone_normalized: existing.phone_normalized ? String(existing.phone_normalized) : undefined,
        business_id: existing.business_id != null ? String(existing.business_id) : null,
        user_id: existing.user_id != null ? String(existing.user_id) : null,
      };
    }
  }

  const nowStr = nowIso();
  if (customerId) {
    const canUpdateInTenantScope =
      db.dialect !== 'postgres' || matchedCustomerRow?.business_id === params.businessId;
    const isSelfGlobalCustomerUpdate =
      db.dialect === 'postgres' &&
      matchedCustomerRow?.business_id == null &&
      Boolean(matchedCustomerRow?.user_id) &&
      Boolean(params.actorUserId) &&
      matchedCustomerRow?.user_id === params.actorUserId;

    const runCustomerProfileUpdate = async (exec: DbClient, requireBusinessMatch: boolean) => {
      await exec
        .prepare(
          `UPDATE customers SET
             full_name = CASE WHEN ? != '' THEN ? ELSE full_name END,
             phone = CASE WHEN ? != '' THEN ? ELSE phone END,
             phone_normalized = CASE WHEN ? != '' THEN ? ELSE phone_normalized END,
             email = CASE WHEN ? != '' THEN ? ELSE email END,
             address = CASE WHEN ? != '' THEN ? ELSE address END,
             city = CASE WHEN ? != '' THEN ? ELSE city END,
             state_region = CASE WHEN ? != '' THEN ? ELSE state_region END,
             country = CASE WHEN ? != '' THEN ? ELSE country END,
             nationality = CASE WHEN ? != '' THEN ? ELSE nationality END,
             date_of_birth = CASE WHEN ? != '' THEN ? ELSE date_of_birth END,
             gender = CASE WHEN ? != '' THEN ? ELSE gender END,
             privacy_consent_at = COALESCE(privacy_consent_at, ?),
             updated_at = datetime('now')
           WHERE id = ?${requireBusinessMatch ? ' AND business_id = ?' : ' AND business_id IS NULL'}`
        )
        .run(
          g.fullName,
          g.fullName,
          g.phone,
          g.phone,
          g.phoneNormalized,
          g.phoneNormalized,
          g.email,
          g.email,
          g.address,
          g.address,
          g.city,
          g.city,
          g.stateRegion,
          g.stateRegion,
          g.country,
          g.country,
          g.nationality,
          g.nationality,
          g.dateOfBirth,
          g.dateOfBirth,
          g.gender,
          g.gender,
          g.privacyConsent ? nowStr : null,
          customerId,
          ...(requireBusinessMatch ? [params.businessId] : [])
        );
    };

    if (canUpdateInTenantScope) {
      if (db.dialect === 'postgres') {
        await runCustomerProfileUpdate(db, true);
      } else {
        await db
          .prepare(
            `UPDATE customers SET
               full_name = CASE WHEN ? != '' THEN ? ELSE full_name END,
               phone = CASE WHEN ? != '' THEN ? ELSE phone END,
               phone_normalized = CASE WHEN ? != '' THEN ? ELSE phone_normalized END,
               email = CASE WHEN ? != '' THEN ? ELSE email END,
               address = CASE WHEN ? != '' THEN ? ELSE address END,
               city = CASE WHEN ? != '' THEN ? ELSE city END,
               state_region = CASE WHEN ? != '' THEN ? ELSE state_region END,
               country = CASE WHEN ? != '' THEN ? ELSE country END,
               nationality = CASE WHEN ? != '' THEN ? ELSE nationality END,
               date_of_birth = CASE WHEN ? != '' THEN ? ELSE date_of_birth END,
               gender = CASE WHEN ? != '' THEN ? ELSE gender END,
               privacy_consent_at = COALESCE(privacy_consent_at, ?),
               updated_at = datetime('now')
             WHERE id = ?`
          )
          .run(
            g.fullName,
            g.fullName,
            g.phone,
            g.phone,
            g.phoneNormalized,
            g.phoneNormalized,
            g.email,
            g.email,
            g.address,
            g.address,
            g.city,
            g.city,
            g.stateRegion,
            g.stateRegion,
            g.country,
            g.country,
            g.nationality,
            g.nationality,
            g.dateOfBirth,
            g.dateOfBirth,
            g.gender,
            g.gender,
            g.privacyConsent ? nowStr : null,
            customerId
          );
      }
    } else if (isSelfGlobalCustomerUpdate && matchedCustomerRow?.user_id) {
      await withCustomerTransaction(String(matchedCustomerRow.user_id), customerId, (custTx) =>
        runCustomerProfileUpdate(custTx, false)
      );
    }
    // Note: if a hotel staff member checks in an external/global registered customer,
    // tenant-level guest details stay in guest_registrations without overwriting the global account.
  } else {
    customerId = newId('cus');
    await db
      .prepare(
        `INSERT INTO customers
         (id, customer_ref, business_id, full_name, email, phone, phone_normalized, address, city, state_region, country, nationality, date_of_birth, gender, privacy_consent_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(
        customerId,
        `CUS-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        params.businessId,
        g.fullName,
        g.email,
        g.phone,
        g.phoneNormalized,
        g.address,
        g.city,
        g.stateRegion,
        g.country,
        g.nationality,
        g.dateOfBirth,
        g.gender,
        g.privacyConsent ? nowStr : null
      );
  }

  let docStoragePath = '';
  let docMime = '';
  let docProvider: 'supabase_private' | 'local_encrypted' = 'local_encrypted';
  if (g.idDocumentDataUrl) {
    const savedDoc = await saveGuestIdDocumentToPrivateStorage(params.businessId, g.idDocumentDataUrl);
    docStoragePath = savedDoc.storagePath;
    docMime = savedDoc.mimeType;
    docProvider = savedDoc.provider;
  }

  const encryptedId = g.idNumber ? encryptSecret(g.idNumber) : '';
  const maskedId = g.idNumber ? maskIdNumber(g.idNumber) : '';
  const retentionUntilDate = new Date(
    new Date(`${params.checkOutDate.slice(0, 10)}T00:00:00Z`).getTime() +
      Math.max(7, params.retentionDays) * 86_400_000
  ).toISOString();

  const existingReg = (await db
    .prepare(`SELECT id, id_document_storage_path FROM guest_registrations WHERE reservation_id = ? AND business_id = ?`)
    .get(params.reservationId, params.businessId)) as { id: string; id_document_storage_path?: string } | undefined;

  const registrationId = existingReg?.id || newId('greg');

  if (existingReg) {
    await db
      .prepare(
        `UPDATE guest_registrations SET
           customer_id = ?,
           full_name = ?,
           phone = ?,
           phone_normalized = ?,
           email = CASE WHEN ? != '' THEN ? ELSE email END,
           address = CASE WHEN ? != '' THEN ? ELSE address END,
           city = CASE WHEN ? != '' THEN ? ELSE city END,
           state_region = CASE WHEN ? != '' THEN ? ELSE state_region END,
           country = CASE WHEN ? != '' THEN ? ELSE country END,
           nationality = CASE WHEN ? != '' THEN ? ELSE nationality END,
           date_of_birth = CASE WHEN ? != '' THEN ? ELSE date_of_birth END,
           gender = CASE WHEN ? != '' THEN ? ELSE gender END,
           id_type = CASE WHEN ? != '' THEN ? ELSE id_type END,
           id_number_encrypted = CASE WHEN ? != '' THEN ? ELSE id_number_encrypted END,
           id_number_masked = CASE WHEN ? != '' THEN ? ELSE id_number_masked END,
           id_issuing_country = CASE WHEN ? != '' THEN ? ELSE id_issuing_country END,
           id_expiry_date = CASE WHEN ? != '' THEN ? ELSE id_expiry_date END,
           id_expiry_status = CASE WHEN ? != 'not_provided' THEN ? ELSE id_expiry_status END,
           id_document_storage_path = CASE WHEN ? != '' THEN ? ELSE id_document_storage_path END,
           id_document_storage_provider = CASE WHEN ? != '' THEN ? ELSE id_document_storage_provider END,
           id_document_mime = CASE WHEN ? != '' THEN ? ELSE id_document_mime END,
           id_document_retention_until = ?,
           id_verified_at = COALESCE(?, id_verified_at),
           id_verified_by_user_id = COALESCE(?, id_verified_by_user_id),
           privacy_consent_given = CASE WHEN ? = 1 THEN 1 ELSE privacy_consent_given END,
           privacy_consent_at = COALESCE(privacy_consent_at, ?),
           updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(
        customerId,
        g.fullName,
        g.phone,
        g.phoneNormalized,
        g.email,
        g.email,
        g.address,
        g.address,
        g.city,
        g.city,
        g.stateRegion,
        g.stateRegion,
        g.country,
        g.country,
        g.nationality,
        g.nationality,
        g.dateOfBirth,
        g.dateOfBirth,
        g.gender,
        g.gender,
        g.idType,
        g.idType,
        encryptedId,
        encryptedId,
        maskedId,
        maskedId,
        g.idIssuingCountry,
        g.idIssuingCountry,
        g.idExpiryDate,
        g.idExpiryDate,
        g.idExpiryStatus,
        g.idExpiryStatus,
        docStoragePath,
        docStoragePath,
        docStoragePath ? docProvider : '',
        docProvider,
        docMime,
        docMime,
        retentionUntilDate,
        params.verifiedAtCheckIn && maskedId ? nowStr : null,
        params.verifiedAtCheckIn && maskedId ? params.actorUserId ?? null : null,
        g.privacyConsent ? 1 : 0,
        g.privacyConsent ? nowStr : null,
        registrationId
      );
  } else {
    await db
      .prepare(
        `INSERT INTO guest_registrations
         (id, business_id, reservation_id, customer_id, full_name, phone, phone_normalized,
          email, address, city, state_region, country, nationality, date_of_birth, gender,
          id_type, id_number_encrypted, id_number_masked, id_issuing_country, id_expiry_date, id_expiry_status,
          id_document_storage_path, id_document_storage_provider, id_document_mime, id_document_retention_until,
          id_verified_at, id_verified_by_user_id, privacy_consent_given, privacy_consent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        registrationId,
        params.businessId,
        params.reservationId,
        customerId,
        g.fullName,
        g.phone,
        g.phoneNormalized,
        g.email,
        g.address,
        g.city,
        g.stateRegion,
        g.country,
        g.nationality,
        g.dateOfBirth,
        g.gender,
        g.idType,
        encryptedId,
        maskedId,
        g.idIssuingCountry,
        g.idExpiryDate,
        g.idExpiryStatus,
        docStoragePath,
        docProvider,
        docMime,
        retentionUntilDate,
        params.verifiedAtCheckIn && maskedId ? nowStr : null,
        params.verifiedAtCheckIn && maskedId ? params.actorUserId ?? null : null,
        g.privacyConsent ? 1 : 0,
        g.privacyConsent ? nowStr : null
      );
  }

  await db
    .prepare(`UPDATE reservations SET customer_id = ? WHERE id = ? AND business_id = ?`)
    .run(params.customerId || customerId, params.reservationId, params.businessId);

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: params.branchId,
    actorUserId: params.actorUserId ?? null,
    actorName: params.actorName,
    action: maskedId ? 'guest_registration_with_id_recorded' : 'guest_registration_recorded',
    entityType: 'guest_registration',
    entityId: registrationId,
    newValue: {
      reservationId: params.reservationId,
      customerId,
      fullName: g.fullName,
      phoneNormalized: g.phoneNormalized,
      hasIdNumber: Boolean(maskedId),
      idType: g.idType || null,
      idMasked: maskedId || null,
      idExpiryStatus: g.idExpiryStatus,
      hasIdDocument: Boolean(docStoragePath),
      storageProvider: docStoragePath ? docProvider : null,
    },
  });

  return {
    registrationId,
    customerId,
    hasIdOnFile: Boolean(maskedId || existingReg?.id_document_storage_path),
  };
}

export async function getGuestRegistrationForAuthorizedStaff(
  db: DbClient,
  params: {
    businessId: string;
    registrationOrReservationId: string;
    actorUserId: string;
    actorName: string;
    revealIdNumber?: boolean;
    includeSignedDocumentUrl?: boolean;
  }
) {
  const reg = (await db
    .prepare(
      `SELECT gr.*, r.booking_ref, r.check_in_date, r.check_out_date, r.status AS reservation_status,
              rm.room_number
       FROM guest_registrations gr
       LEFT JOIN reservations r ON r.id = gr.reservation_id
       LEFT JOIN rooms rm ON rm.id = r.room_id
       WHERE gr.business_id = ? AND (gr.id = ? OR gr.reservation_id = ?)
       LIMIT 1`
    )
    .get(params.businessId, params.registrationOrReservationId, params.registrationOrReservationId)) as
    | Record<string, unknown>
    | undefined;

  if (!reg) {
    throw new DomainError('Guest registration not found for this business', 404);
  }

  let decryptedIdNumber = '';
  if (params.revealIdNumber && reg.id_number_encrypted && !reg.id_document_deleted_at) {
    decryptedIdNumber = decryptSecret(String(reg.id_number_encrypted));
    await recordAuditLog(db, {
      businessId: params.businessId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'guest_id_number_viewed',
      entityType: 'guest_registration',
      entityId: String(reg.id),
      newValue: {
        reservationId: reg.reservation_id,
        idType: reg.id_type,
        idMasked: reg.id_number_masked,
      },
    });
  }

  const hasDoc = Boolean(reg.id_document_storage_path && !reg.id_document_deleted_at);
  let signedDocumentUrl: string | undefined;
  let signedDocumentExpiresAt: string | undefined;
  if (hasDoc && params.includeSignedDocumentUrl) {
    const signed = await createShortLivedGuestDocumentSignedUrl({
      registrationId: String(reg.id),
      businessId: params.businessId,
      userId: params.actorUserId,
      storagePath: String(reg.id_document_storage_path),
      provider: String(reg.id_document_storage_provider || 'local_encrypted'),
      expiresInSeconds: 120,
    });
    signedDocumentUrl = signed.signedUrl;
    signedDocumentExpiresAt = signed.expiresAt;
  }

  const expiryEval = evaluateDocumentExpiry(
    String(reg.id_expiry_date || ''),
    reg.check_in_date ? String(reg.check_in_date) : undefined
  );

  return {
    id: String(reg.id),
    businessId: String(reg.business_id),
    reservationId: reg.reservation_id ? String(reg.reservation_id) : null,
    bookingRef: reg.booking_ref ? String(reg.booking_ref) : null,
    roomNumber: reg.room_number ? String(reg.room_number) : null,
    checkInDate: reg.check_in_date ? String(reg.check_in_date) : null,
    checkOutDate: reg.check_out_date ? String(reg.check_out_date) : null,
    reservationStatus: reg.reservation_status ? String(reg.reservation_status) : null,
    customerId: reg.customer_id ? String(reg.customer_id) : null,
    fullName: String(reg.full_name || ''),
    phone: String(reg.phone || ''),
    email: String(reg.email || ''),
    address: String(reg.address || ''),
    city: String(reg.city || ''),
    stateRegion: String(reg.state_region || ''),
    country: String(reg.country || ''),
    nationality: String(reg.nationality || ''),
    dateOfBirth: String(reg.date_of_birth || ''),
    gender: String(reg.gender || ''),
    idType: String(reg.id_type || '') as GuestIdType,
    idTypeLabel: reg.id_type ? GUEST_ID_TYPE_LABELS[reg.id_type as Exclude<GuestIdType, ''>] || '' : '',
    idNumberMasked: String(reg.id_number_masked || ''),
    idNumber: decryptedIdNumber || undefined,
    idIssuingCountry: String(reg.id_issuing_country || ''),
    idExpiryDate: String(reg.id_expiry_date || ''),
    idExpiryStatus: reg.id_type === 'nin' ? 'not_provided' : expiryEval.status,
    idExpiryLabel: reg.id_type === 'nin' ? 'No expiry on NIN' : expiryEval.label,
    hasDocumentImage: hasDoc,
    signedDocumentUrl,
    signedDocumentExpiresAt,
    idDocumentDeletedAt: reg.id_document_deleted_at ? String(reg.id_document_deleted_at) : null,
    idDocumentRetentionUntil: reg.id_document_retention_until
      ? String(reg.id_document_retention_until)
      : null,
    idVerifiedAt: reg.id_verified_at ? String(reg.id_verified_at) : null,
    privacyConsentGiven: Number(reg.privacy_consent_given) === 1,
    privacyConsentAt: reg.privacy_consent_at ? String(reg.privacy_consent_at) : null,
    createdAt: String(reg.created_at || ''),
    updatedAt: String(reg.updated_at || ''),
  };
}

export async function purgeExpiredGuestIdDocuments(
  db: DbClient,
  businessId?: string
): Promise<{ purgedCount: number; failedCount: number }> {
  const { withTenantTransaction } = await import('@/lib/db/client');
  const { withPlatformReadOrWrite } = await import('@/lib/auth/pg-auth-rpc');
  const nowStr = nowIso();
  const whereBiz = businessId ? 'AND business_id = ?' : '';
  const args = businessId ? [nowStr, businessId] : [nowStr];

  const rows = (await (businessId
    ? withTenantTransaction(businessId, (exec) =>
        exec
          .prepare(
            `SELECT id, business_id, id_document_storage_path, id_document_storage_provider, id_purge_attempts
             FROM guest_registrations
             WHERE id_document_deleted_at IS NULL
               AND id_document_retention_until IS NOT NULL
               AND id_document_retention_until <= ?
               AND COALESCE(id_purge_attempts, 0) < 5
               ${whereBiz}`
          )
          .all(...args)
      )
    : withPlatformReadOrWrite(db, 'gnv_retention_cron', (exec) =>
        exec
          .prepare(
            `SELECT id, business_id, id_document_storage_path, id_document_storage_provider, id_purge_attempts
             FROM guest_registrations
             WHERE id_document_deleted_at IS NULL
               AND id_document_retention_until IS NOT NULL
               AND id_document_retention_until <= ?
               AND COALESCE(id_purge_attempts, 0) < 5
               ${whereBiz}`
          )
          .all(...args)
      ))) as Array<{
    id: string;
    business_id: string;
    id_document_storage_path: string;
    id_document_storage_provider?: string;
    id_purge_attempts?: number;
  }>;

  let purgedCount = 0;
  let failedCount = 0;

  for (const row of rows) {
    // External Storage object deletion executes outside database transactions
    if (row.id_document_storage_path) {
      const delRes = await deletePrivateGuestIdDocument(
        row.id_document_storage_path,
        row.id_document_storage_provider || 'local_encrypted'
      );
      if (!delRes.deleted) {
        failedCount += 1;
        await withTenantTransaction(row.business_id, async (tx) => {
          await tx
            .prepare(
              `UPDATE guest_registrations
               SET id_purge_attempts = COALESCE(id_purge_attempts, 0) + 1,
                   id_purge_last_error = ?,
                   updated_at = datetime('now')
               WHERE id = ? AND business_id = ?`
            )
            .run(delRes.error || 'Storage purge failed', row.id, row.business_id);
          await recordAuditLog(tx, {
            businessId: row.business_id,
            actorUserId: null,
            actorName: 'Retention Scheduler',
            action: 'guest_id_purge_failed',
            entityType: 'guest_registration',
            entityId: row.id,
            newValue: { attempt: Number(row.id_purge_attempts || 0) + 1, error: delRes.error },
          });
        });
        continue;
      }
    }

    await withTenantTransaction(row.business_id, async (tx) => {
      await tx
        .prepare(
          `UPDATE guest_registrations
           SET id_number_encrypted = '',
               id_document_storage_path = '',
               id_document_deleted_at = ?,
               id_purge_last_error = '',
               updated_at = datetime('now')
           WHERE id = ? AND business_id = ? AND id_document_deleted_at IS NULL`
        )
        .run(nowStr, row.id, row.business_id);

      await recordAuditLog(tx, {
        businessId: row.business_id,
        actorUserId: null,
        actorName: 'Retention Scheduler',
        action: 'guest_id_retention_purged',
        entityType: 'guest_registration',
        entityId: row.id,
        newValue: { purgedAt: nowStr, preservedFinancials: true },
      });
    });
    purgedCount += 1;
  }

  return { purgedCount, failedCount };
}

export { normalizePhone, validateAndNormalizePhone };
