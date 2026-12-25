import crypto from 'node:crypto';
import type { DbClient } from '@/lib/db/client';
import { nowIso } from '@/lib/db/client';
import { decryptSecret, encryptSecret, getAuthSecret } from '@/lib/auth/crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1; // Allow -1 / 0 / +1 30-second steps for minor client clock drift

export function encodeBase32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/=+$/g, '').replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpBase32Secret(byteLength = 20): string {
  return encodeBase32(crypto.randomBytes(byteLength));
}

export function buildTotpOtpAuthUri(params: {
  email: string;
  base32Secret: string;
  issuer?: string;
}): string {
  const issuer = params.issuer || 'HOSPITALITY OS (GNV)';
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(params.email.trim().toLowerCase())}`;
  return `otpauth://totp/${label}?secret=${params.base32Secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
}

export function computeTotpAtStep(base32Secret: string, counterStep: number): string {
  const key = decodeBase32(base32Secret);
  const counterBuf = Buffer.alloc(8);
  const high = Math.floor(counterStep / 0x100000000);
  const low = counterStep >>> 0;
  counterBuf.writeUInt32BE(high, 0);
  counterBuf.writeUInt32BE(low, 4);

  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binCode =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binCode % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export function verifyTotpSecretCode(
  base32Secret: string,
  submittedCode: string,
  options?: { nowMs?: number; lastAcceptedStep?: number | null; window?: number }
): { valid: true; step: number } | { valid: false; reason: 'invalid_format' | 'mismatch' | 'replay' } {
  const normalized = submittedCode.replace(/\s|-/g, '').trim();
  if (!/^\d{6}$/.test(normalized)) {
    return { valid: false, reason: 'invalid_format' };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const currentStep = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
  const win = options?.window ?? TOTP_WINDOW;
  const submittedBuf = Buffer.from(normalized, 'utf8');

  for (let offset = -win; offset <= win; offset++) {
    const candidateStep = currentStep + offset;
    if (
      options?.lastAcceptedStep !== null &&
      options?.lastAcceptedStep !== undefined &&
      candidateStep <= options.lastAcceptedStep
    ) {
      // Check if code matches an already-used step so we report replay distinctly
      const pastCode = computeTotpAtStep(base32Secret, candidateStep);
      const pastBuf = Buffer.from(pastCode, 'utf8');
      if (pastBuf.length === submittedBuf.length && crypto.timingSafeEqual(pastBuf, submittedBuf)) {
        return { valid: false, reason: 'replay' };
      }
      continue;
    }

    const expectedCode = computeTotpAtStep(base32Secret, candidateStep);
    const expectedBuf = Buffer.from(expectedCode, 'utf8');
    if (expectedBuf.length === submittedBuf.length && crypto.timingSafeEqual(expectedBuf, submittedBuf)) {
      return { valid: true, step: candidateStep };
    }
  }

  return { valid: false, reason: 'mismatch' };
}

export function generateRecoveryCodes(count = 10): {
  plaintextCodes: string[];
  codeHashes: string[];
} {
  const plaintextCodes: string[] = [];
  const codeHashes: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(6).toString('hex').toUpperCase();
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
    plaintextCodes.push(formatted);
    codeHashes.push(hashRecoveryCode(formatted));
  }
  return { plaintextCodes, codeHashes };
}

export function hashRecoveryCode(rawCode: string): string {
  const normalized = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return crypto.createHmac('sha256', getAuthSecret()).update(`mfa-recovery:${normalized}`).digest('hex');
}

export async function provisionPlatformTotpCredentials(
  db: DbClient,
  params: {
    userId: string;
    email: string;
    enableImmediately?: boolean;
  }
): Promise<{
  base32Secret: string;
  otpauthUri: string;
  recoveryCodes: string[];
}> {
  const base32Secret = generateTotpBase32Secret();
  const encrypted = encryptSecret(base32Secret);
  const { plaintextCodes, codeHashes } = generateRecoveryCodes(10);
  const now = nowIso();
  const enabled = params.enableImmediately ? 1 : 0;

  await db
    .prepare(
      `INSERT INTO platform_mfa_credentials (
         user_id, totp_secret_encrypted, totp_enabled, totp_enrolled_at, totp_verified_at,
         last_totp_step, recovery_codes_hash_json, recovery_codes_remaining, updated_at
       ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         totp_secret_encrypted = EXCLUDED.totp_secret_encrypted,
         totp_enabled = EXCLUDED.totp_enabled,
         totp_enrolled_at = EXCLUDED.totp_enrolled_at,
         totp_verified_at = EXCLUDED.totp_verified_at,
         last_totp_step = NULL,
         recovery_codes_hash_json = EXCLUDED.recovery_codes_hash_json,
         recovery_codes_remaining = EXCLUDED.recovery_codes_remaining,
         updated_at = EXCLUDED.updated_at`
    )
    .run(
      params.userId,
      encrypted,
      enabled,
      now,
      enabled ? now : null,
      JSON.stringify(codeHashes),
      codeHashes.length,
      now
    );

  return {
    base32Secret,
    otpauthUri: buildTotpOtpAuthUri({ email: params.email, base32Secret }),
    recoveryCodes: plaintextCodes,
  };
}

export async function verifyAndActivatePlatformTotp(
  db: DbClient,
  userId: string,
  submittedCode: string
): Promise<{ activated: boolean; reason?: string }> {
  const row = (await db
    .prepare(`SELECT * FROM platform_mfa_credentials WHERE user_id = ?`)
    .get(userId)) as Record<string, unknown> | undefined;
  if (!row || !row.totp_secret_encrypted) {
    return { activated: false, reason: 'MFA enrollment has not been initiated.' };
  }
  const secret = decryptSecret(String(row.totp_secret_encrypted));
  const check = verifyTotpSecretCode(secret, submittedCode, {
    lastAcceptedStep: row.last_totp_step !== null && row.last_totp_step !== undefined ? Number(row.last_totp_step) : null,
  });
  if (!check.valid) {
    return {
      activated: false,
      reason: check.reason === 'replay' ? 'This TOTP code has already been used. Wait for the next code.' : 'Invalid authenticator code.',
    };
  }
  const now = nowIso();
  await db
    .prepare(
      `UPDATE platform_mfa_credentials
       SET totp_enabled = 1, totp_verified_at = COALESCE(totp_verified_at, ?), last_totp_step = ?, updated_at = ?
       WHERE user_id = ?`
    )
    .run(now, check.step, now, userId);
  return { activated: true };
}

export async function verifyPlatformMfaFactor(
  db: DbClient,
  params: {
    userId: string;
    totpCode?: string;
    recoveryCode?: string;
  }
): Promise<{ verified: boolean; method?: 'totp' | 'recovery_code'; reason?: string; remainingRecoveryCodes?: number }> {
  const row = (await db
    .prepare(`SELECT * FROM platform_mfa_credentials WHERE user_id = ?`)
    .get(params.userId)) as Record<string, unknown> | undefined;
  if (!row || Number(row.totp_enabled || 0) !== 1 || !row.totp_secret_encrypted) {
    return { verified: false, reason: 'TOTP MFA is not enabled for this account.' };
  }

  if (params.totpCode && params.totpCode.trim()) {
    const secret = decryptSecret(String(row.totp_secret_encrypted));
    const lastStep =
      row.last_totp_step !== null && row.last_totp_step !== undefined
        ? Number(row.last_totp_step)
        : null;
    const check = verifyTotpSecretCode(secret, params.totpCode, { lastAcceptedStep: lastStep });
    if (!check.valid) {
      return {
        verified: false,
        reason:
          check.reason === 'replay'
            ? 'Authenticator code already used. Wait 30 seconds for a fresh code.'
            : 'Invalid authenticator code.',
      };
    }

    const now = nowIso();
    const upd = await db
      .prepare(
        `UPDATE platform_mfa_credentials
         SET last_totp_step = ?, totp_verified_at = ?, updated_at = ?
         WHERE user_id = ? AND (last_totp_step IS NULL OR last_totp_step < ?)`
      )
      .run(check.step, now, now, params.userId, check.step);

    if (Number(upd.changes || 0) === 0) {
      return { verified: false, reason: 'Authenticator code already consumed.' };
    }
    return { verified: true, method: 'totp' };
  }

  if (params.recoveryCode && params.recoveryCode.trim()) {
    let hashes: string[] = [];
    try {
      const parsed = JSON.parse(String(row.recovery_codes_hash_json || '[]'));
      if (Array.isArray(parsed)) hashes = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      hashes = [];
    }
    const candidateHash = hashRecoveryCode(params.recoveryCode);
    const candidateBuf = Buffer.from(candidateHash, 'utf8');
    let matchIndex = -1;
    for (let i = 0; i < hashes.length; i++) {
      const storedBuf = Buffer.from(hashes[i], 'utf8');
      if (storedBuf.length === candidateBuf.length && crypto.timingSafeEqual(storedBuf, candidateBuf)) {
        matchIndex = i;
        break;
      }
    }
    if (matchIndex === -1) {
      return { verified: false, reason: 'Invalid or already used recovery code.' };
    }
    const remainingHashes = hashes.filter((_, idx) => idx !== matchIndex);
    const now = nowIso();
    await db
      .prepare(
        `UPDATE platform_mfa_credentials
         SET recovery_codes_hash_json = ?, recovery_codes_remaining = ?, updated_at = ?
         WHERE user_id = ?`
      )
      .run(JSON.stringify(remainingHashes), remainingHashes.length, now, params.userId);
    return { verified: true, method: 'recovery_code', remainingRecoveryCodes: remainingHashes.length };
  }

  return { verified: false, reason: 'Authenticator TOTP code or recovery code is required.' };
}

export interface PlatformMfaChallengePayload {
  userId: string;
  portalScope: 'gnv_staff' | 'root_control' | 'super_admin';
  purpose: 'login_mfa' | 'enroll_mfa';
  nonce: string;
  exp: number;
}

export function createPlatformMfaChallengeToken(
  userId: string,
  portalScope: 'gnv_staff' | 'root_control' | 'super_admin',
  ttlMs = 5 * 60 * 1000,
  purpose: 'login_mfa' | 'enroll_mfa' = 'login_mfa'
): string {
  const payload: PlatformMfaChallengePayload = {
    userId,
    portalScope,
    purpose,
    nonce: crypto.randomBytes(12).toString('hex'),
    exp: Date.now() + ttlMs,
  };
  const bodyB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getAuthSecret()).update(`mfa-chal:${bodyB64}`).digest('base64url');
  return `${bodyB64}.${sig}`;
}

export function verifyPlatformMfaChallengeToken(
  token: string,
  expectedPurpose?: 'login_mfa' | 'enroll_mfa'
): PlatformMfaChallengePayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [bodyB64, sig] = parts;
  if (!bodyB64 || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', getAuthSecret()).update(`mfa-chal:${bodyB64}`).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8')) as PlatformMfaChallengePayload;
    if (!parsed.userId || !parsed.exp || parsed.exp <= Date.now()) return null;
    if (expectedPurpose && parsed.purpose !== expectedPurpose) return null;
    return parsed;
  } catch {
    return null;
  }
}
