import crypto from 'node:crypto';

const DEV_DEFAULT_AUTH_SECRET = 'hospitality-os-dev-secret-change-in-production';
const PLACEHOLDER_PREFIXES = ['replace-with-', 'paste-your-', 'changeme', 'example-'];

function isWeakOrPlaceholderSecret(val: string | undefined): boolean {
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

function deriveScryptHash(password: string, salt: string): Buffer {
  try {
    return crypto.scryptSync(password, salt, 64, { maxmem: 64 * 1024 * 1024 });
  } catch {
    return crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = deriveScryptHash(password, salt).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = deriveScryptHash(password, salt);
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derived, expectedBuf);
  } catch {
    return false;
  }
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
