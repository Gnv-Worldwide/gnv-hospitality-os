import crypto from 'node:crypto';

const DEV_DEFAULT_AUTH_SECRET = 'hospitality-os-dev-secret-change-in-production';
const PLACEHOLDER_PREFIXES = ['replace-with-', 'paste-your-', 'changeme', 'example-'];

export function isWeakOrPlaceholderSecret(val: string | undefined): boolean {
  if (!val) return true;
  const trimmed = val.trim();
  if (trimmed.length < 16) return true;
  if (trimmed === DEV_DEFAULT_AUTH_SECRET) return true;
  const low = trimmed.toLowerCase();
  return PLACEHOLDER_PREFIXES.some((p) => low.startsWith(p));
}

export function getAuthSecret(): string {
  const configured = process.env.AUTH_SECRET?.trim();
  const isBuildPhase = process.env.NEXT_PHASE === 'phase-production-build';
  if (process.env.NODE_ENV === 'production' && !isBuildPhase && isWeakOrPlaceholderSecret(configured)) {
    throw new Error(
      'SECURITY ERROR: AUTH_SECRET must be set to a strong non-default secret (>=16 chars) in production.'
    );
  }
  return configured || DEV_DEFAULT_AUTH_SECRET;
}

const aesKeyCache = new Map<string, Buffer>();

export function getEncryptionAesKey(): Buffer {
  const isBuildPhase = process.env.NEXT_PHASE === 'phase-production-build';
  const configuredEnc = process.env.PAYMENT_ENCRYPTION_KEY?.trim();
  const configuredAuth = process.env.AUTH_SECRET?.trim();

  if (process.env.NODE_ENV === 'production' && !isBuildPhase) {
    if (configuredEnc !== undefined && isWeakOrPlaceholderSecret(configuredEnc)) {
      throw new Error(
        'SECURITY ERROR: PAYMENT_ENCRYPTION_KEY must be set to a strong non-default secret (>=16 chars) in production.'
      );
    }
    if (!configuredEnc && isWeakOrPlaceholderSecret(configuredAuth)) {
      throw new Error(
        'SECURITY ERROR: PAYMENT_ENCRYPTION_KEY (or strong AUTH_SECRET) must be configured in production.'
      );
    }
  }

  const material = configuredEnc || configuredAuth || DEV_DEFAULT_AUTH_SECRET;
  const cached = aesKeyCache.get(material);
  if (cached) return cached;

  const derived = crypto.scryptSync(material, 'hospitality-os-payment-secrets-v1', 32);
  aesKeyCache.set(material, derived);
  return derived;
}

export function encryptSecret(plaintext: string): string {
  const clean = plaintext.trim();
  if (!clean) return '';
  const key = getEncryptionAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(stored: string | null | undefined): string {
  if (!stored) return '';
  if (!stored.startsWith('v1:')) {
    return stored;
  }
  const parts = stored.split(':');
  if (parts.length !== 4) return '';
  const [, ivHex, tagHex, encHex] = parts;
  try {
    const key = getEncryptionAesKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}

const BINARY_HEADER = Buffer.from('HOS1', 'ascii'); // 4-byte magic header

export function encryptBytes(plainBytes: Buffer): Buffer {
  const key = getEncryptionAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([BINARY_HEADER, iv, tag, encrypted]);
}

export function decryptBytes(storedBytes: Buffer): Buffer | null {
  if (storedBytes.byteLength < 4 + 12 + 16) return null;
  if (!storedBytes.subarray(0, 4).equals(BINARY_HEADER)) return null;
  const iv = storedBytes.subarray(4, 16);
  const tag = storedBytes.subarray(16, 32);
  const ciphertext = storedBytes.subarray(32);
  try {
    const key = getEncryptionAesKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return null;
  }
}

export function createSignedResourceSignature(params: {
  resourceId: string;
  businessId: string;
  userId: string;
  expiresAtUnixSec: number;
}): string {
  const payload = `${params.resourceId}:${params.businessId}:${params.userId}:${params.expiresAtUnixSec}`;
  return crypto.createHmac('sha256', getAuthSecret()).update(payload).digest('hex');
}

export function verifySignedResourceSignature(params: {
  resourceId: string;
  businessId: string;
  userId: string;
  expiresAtUnixSec: number;
  signature: string;
}): boolean {
  if (!params.signature || !Number.isFinite(params.expiresAtUnixSec)) return false;
  if (Math.floor(Date.now() / 1000) > params.expiresAtUnixSec) return false;
  const expected = createSignedResourceSignature(params);
  const a = Buffer.from(params.signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function maskSecret(plaintext: string | null | undefined): string {
  if (!plaintext) return '';
  if (plaintext.length <= 8) return '••••••••';
  return `${plaintext.slice(0, 6)}••••••${plaintext.slice(-4)}`;
}

export const MIN_PASSWORD_LENGTH = 6;
export const PRIVILEGED_MIN_PASSWORD_LENGTH = 12;
export const MAX_NEW_PASSWORD_LENGTH = 128;
export const MAX_VERIFY_PASSWORD_LENGTH = 1024;

export type PasswordValidationResult =
  | { valid: true; password: string }
  | { valid: false; error: string };

/**
 * Enforces stronger password complexity for Level 1/2/3 internal GNV platform accounts.
 */
export function validatePrivilegedPasswordPolicy(rawPassword: unknown): PasswordValidationResult {
  const base = validateNewPasswordPolicy(rawPassword, PRIVILEGED_MIN_PASSWORD_LENGTH);
  if (!base.valid) return base;
  const pw = base.password;
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) {
    return {
      valid: false,
      error:
        'Platform administrator passwords must include uppercase, lowercase, a number, and a special character.',
    };
  }
  return { valid: true, password: pw };
}

/**
 * Validates new passwords consistently across registration, reset, and onboarding flows.
 */
export function validateNewPasswordPolicy(
  rawPassword: unknown,
  minLength = MIN_PASSWORD_LENGTH
): PasswordValidationResult {
  if (typeof rawPassword !== 'string') {
    return { valid: false, error: `Password must be between ${minLength} and ${MAX_NEW_PASSWORD_LENGTH} characters.` };
  }
  if (!rawPassword || !rawPassword.trim()) {
    return { valid: false, error: 'Password cannot be empty or whitespace only.' };
  }
  if (rawPassword.length < minLength) {
    return { valid: false, error: `Password must be at least ${minLength} characters.` };
  }
  if (rawPassword.length > MAX_NEW_PASSWORD_LENGTH) {
    return { valid: false, error: `Password cannot exceed ${MAX_NEW_PASSWORD_LENGTH} characters.` };
  }
  return { valid: true, password: rawPassword };
}

const STORED_SALT_HEX_RE = /^[0-9a-f]{16,128}$/i;
const STORED_DIGEST_HEX_RE = /^[0-9a-f]{128}$/i;

function parseStoredPasswordHash(storedHash: unknown): { salt: string; expectedBuf: Buffer } | null {
  if (!storedHash || typeof storedHash !== 'string') return null;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return null;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return null;
  if (!STORED_SALT_HEX_RE.test(salt) || !STORED_DIGEST_HEX_RE.test(expectedHex)) {
    return null;
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (expectedBuf.length !== 64) return null;
  return { salt, expectedBuf };
}

function deriveScryptHash(password: string, salt: string): Buffer {
  try {
    return crypto.scryptSync(password, salt, 64, { maxmem: 64 * 1024 * 1024 });
  } catch {
    return crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  }
}

function deriveScryptHashAsync(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { maxmem: 64 * 1024 * 1024 }, (err, key) => {
      if (!err) {
        resolve(key);
        return;
      }
      crypto.scrypt(
        password,
        salt,
        64,
        { N: 16384, r: 8, p: 1, maxmem: 128 * 1024 * 1024 },
        (fallbackErr, fallbackKey) => {
          if (fallbackErr) reject(fallbackErr);
          else resolve(fallbackKey);
        }
      );
    });
  });
}

let cachedDummyPasswordHash: string | null = null;
function getDummyPasswordHash(): string {
  if (!cachedDummyPasswordHash) {
    cachedDummyPasswordHash = hashPassword(crypto.randomBytes(24).toString('hex'));
  }
  return cachedDummyPasswordHash;
}

export function hashPassword(password: string): string {
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_VERIFY_PASSWORD_LENGTH) {
    throw new Error(`Password length must be between 1 and ${MAX_VERIFY_PASSWORD_LENGTH} characters.`);
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = deriveScryptHash(password, salt).toString('hex');
  return `${salt}:${derived}`;
}

export async function hashPasswordAsync(password: string): Promise<string> {
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_VERIFY_PASSWORD_LENGTH) {
    throw new Error(`Password length must be between 1 and ${MAX_VERIFY_PASSWORD_LENGTH} characters.`);
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await deriveScryptHashAsync(password, salt)).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_VERIFY_PASSWORD_LENGTH) {
    return false;
  }
  const parsed = parseStoredPasswordHash(storedHash);
  if (!parsed) return false;
  try {
    const derived = deriveScryptHash(password, parsed.salt);
    if (derived.length !== parsed.expectedBuf.length) return false;
    return crypto.timingSafeEqual(derived, parsed.expectedBuf);
  } catch {
    return false;
  }
}

export async function verifyPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_VERIFY_PASSWORD_LENGTH) {
    return false;
  }
  const parsed = parseStoredPasswordHash(storedHash);
  if (!parsed) return false;
  try {
    const derived = await deriveScryptHashAsync(password, parsed.salt);
    if (derived.length !== parsed.expectedBuf.length) return false;
    return crypto.timingSafeEqual(derived, parsed.expectedBuf);
  } catch {
    return false;
  }
}

/**
 * Executes an async scrypt verification against an ephemeral dummy hash to equalize
 * login response timing for non-existent accounts without burning work on oversized inputs.
 */
export async function verifyDummyPasswordAsync(password: string): Promise<false> {
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_VERIFY_PASSWORD_LENGTH) {
    return false;
  }
  await verifyPasswordAsync(password, getDummyPasswordHash());
  return false;
}

export function generateToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function signSessionCookie(rawToken: string): string {
  const sig = crypto.createHmac('sha256', getAuthSecret()).update(rawToken).digest('hex');
  return `${rawToken}.${sig}`;
}

export function verifySessionCookie(cookieValue: string | undefined | null): string | null {
  if (!cookieValue) return null;
  const dotIdx = cookieValue.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const rawToken = cookieValue.slice(0, dotIdx);
  const sig = cookieValue.slice(dotIdx + 1);
  const expectedSig = crypto.createHmac('sha256', getAuthSecret()).update(rawToken).digest('hex');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  return rawToken;
}
