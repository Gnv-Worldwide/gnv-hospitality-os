import crypto from 'node:crypto';
import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { getAuthSecret } from '@/lib/auth/crypto';
import { sendTransactionalEmail } from '@/lib/email/mailer';
import { escapeHtml } from '@/lib/email/templates';
import { getEmailBrandLogoUrl } from '@/lib/brand/assets';
import { getBrandContactConfig } from '@/lib/config/brand-contact';
import { DomainError } from '@/lib/utils/format';

export type OtpPurpose =
  | 'verify_email'
  | 'reset_password'
  | 'login_mfa'
  | 'sensitive_action_mfa'
  | 'mfa_recovery';

export const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
export const OTP_MAX_ATTEMPTS = 5;

function getOtpSecret(): string {
  return getAuthSecret();
}

let testOtpObserver: ((event: { email: string; purpose: OtpPurpose; code: string }) => void) | null = null;
export function setOtpTestObserver(
  fn: ((event: { email: string; purpose: OtpPurpose; code: string }) => void) | null
): void {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    testOtpObserver = fn;
  }
}

export function generateSixDigitOtp(): string {
  return String(crypto.randomInt(100000, 1000000));
}

export function hashOtpCode(userId: string, purpose: OtpPurpose, code: string): string {
  return crypto
    .createHmac('sha256', getOtpSecret())
    .update(`${purpose}:${userId}:${code.trim()}`)
    .digest('hex');
}

export function buildOtpEmailContent(params: {
  fullName: string;
  code: string;
  purpose: OtpPurpose;
}): { subject: string; text: string; html: string } {
  const brand = getBrandContactConfig();
  const isVerify = params.purpose === 'verify_email';
  const subject = isVerify
    ? 'Verify your HOSPITALITY OS business email'
    : params.purpose === 'login_mfa'
    ? 'Your HOSPITALITY OS login security code'
    : params.purpose === 'sensitive_action_mfa'
    ? 'Your HOSPITALITY OS sensitive action authorization code'
    : params.purpose === 'mfa_recovery'
    ? 'Your HOSPITALITY OS MFA recovery verification code'
    : 'Your HOSPITALITY OS password reset code';
  const intro = isVerify
    ? 'Welcome to HOSPITALITY OS (by GNV Worldwide). Use the 6-digit verification code below to verify your email address and activate your workspace:'
    : params.purpose === 'login_mfa'
    ? 'Use the 6-digit secondary security code below to complete your sign-in verification:'
    : params.purpose === 'sensitive_action_mfa'
    ? 'Use the 6-digit confirmation code below to authorize your requested sensitive administrative action:'
    : params.purpose === 'mfa_recovery'
    ? 'Use the 6-digit recovery verification code below to confirm your MFA account recovery:'
    : 'We received a request to reset your HOSPITALITY OS account password. Enter the 6-digit code below to continue:';

  const text = [
    `Hello ${params.fullName || 'there'},`,
    '',
    intro,
    '',
    `Verification Code: ${params.code}`,
    '',
    'This code expires in 10 minutes and can only be used once.',
    'If you did not request this, you can safely ignore this email.',
    '',
    `Support: ${brand.supportEmail} | Tel/WhatsApp: ${brand.phone}`,
    `${brand.websiteUrl} — HOSPITALITY OS (GNV Worldwide)`,
  ].join('\n');

  const brandLogoUrl = getEmailBrandLogoUrl('wide');
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; background: #031335; color: #f8fafc; border-radius: 16px; border: 1px solid rgba(234,179,8,0.35);">
      <div style="text-align: center; margin-bottom: 18px;">
        <img src="${escapeHtml(brandLogoUrl)}" alt="HOSPITALITY OS" width="240" style="max-width: 100%; height: auto; border-radius: 12px; display: inline-block;" />
      </div>
      <div style="font-size: 11px; font-weight: 700; letter-spacing: 0.08em; color: #facc15; text-transform: uppercase;">
        HOSPITALITY OS • Security Verification
      </div>
      <h2 style="margin: 8px 0 8px; font-size: 20px; color: #ffffff;">${escapeHtml(subject)}</h2>
      <p style="font-size: 14px; line-height: 1.6; color: #cbd5e1;">Hello ${escapeHtml(params.fullName || 'there')},</p>
      <p style="font-size: 14px; line-height: 1.6; color: #cbd5e1;">${escapeHtml(intro)}</p>
      <div style="margin: 22px 0; padding: 18px; background: #071c47; border: 1px solid rgba(234,179,8,0.4); border-radius: 12px; text-align: center;">
        <div style="font-size: 32px; font-weight: 800; letter-spacing: 0.35em; color: #facc15; font-family: monospace;">
          ${escapeHtml(params.code)}
        </div>
      </div>
      <p style="font-size: 12px; color: #94a3b8;">
        Expires in <strong>10 minutes</strong> • Single-use • Max 5 verification attempts.
      </p>
      <p style="font-size: 12px; color: #94a3b8; margin-top: 16px;">
        If you did not initiate this request, please contact <a href="mailto:${escapeHtml(brand.supportEmail)}" style="color:#facc15;">${escapeHtml(brand.supportEmail)}</a> or ${escapeHtml(brand.phone)}.
      </p>
    </div>
  `;

  return { subject, text, html };
}

export interface CreatedOtpRecord {
  otpId: string;
  email: string;
  fullName: string;
  purpose: OtpPurpose;
  code: string;
  expiresAt: string;
  cooldownSeconds: number;
}

export async function createEmailOtpRecord(
  db: DbClient,
  params: {
    userId: string;
    email: string;
    fullName: string;
    purpose: OtpPurpose;
    bypassCooldown?: boolean;
  }
): Promise<CreatedOtpRecord> {
  const emailNorm = params.email.trim().toLowerCase();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();

  if (db.dialect === 'postgres' && !db.rlsContext) {
    const code = generateSixDigitOtp();
    const codeHash = hashOtpCode(params.userId, params.purpose, code);
    const otpId = newId('otp');
    const expiresAt = new Date(nowMs + OTP_TTL_MS).toISOString();

    const issueRes = (await db
      .prepare(`SELECT * FROM public.auth_issue_email_otp(?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .get(
        otpId,
        params.userId,
        emailNorm,
        params.purpose,
        codeHash,
        OTP_MAX_ATTEMPTS,
        expiresAt,
        OTP_RESEND_COOLDOWN_MS / 1000,
        Boolean(params.bypassCooldown)
      )) as { issued?: boolean; retry_after_seconds?: number } | undefined;

    if (!issueRes?.issued) {
      const retryAfterSeconds = Math.max(1, Number(issueRes?.retry_after_seconds || 60));
      throw new DomainError(
        `Please wait ${retryAfterSeconds}s before requesting a new verification code.`,
        429,
        'OTP_COOLDOWN'
      );
    }

    if (testOtpObserver && (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true')) {
      testOtpObserver({ email: emailNorm, purpose: params.purpose, code });
    }

    return {
      otpId,
      email: emailNorm,
      fullName: params.fullName,
      purpose: params.purpose,
      code,
      expiresAt,
      cooldownSeconds: OTP_RESEND_COOLDOWN_MS / 1000,
    };
  }

  if (!params.bypassCooldown) {
    const recent = (await db
      .prepare(
        `SELECT last_sent_at FROM email_otp_codes
         WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(params.userId, params.purpose)) as { last_sent_at: string } | undefined;

    if (recent?.last_sent_at) {
      const elapsedMs = nowMs - new Date(recent.last_sent_at).getTime();
      if (elapsedMs < OTP_RESEND_COOLDOWN_MS) {
        const retryAfterSeconds = Math.max(1, Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsedMs) / 1000));
        throw new DomainError(
          `Please wait ${retryAfterSeconds}s before requesting a new verification code.`,
          429,
          'OTP_COOLDOWN'
        );
      }
    }
  }

  // Invalidate any prior active OTPs for this user & purpose
  await db
    .prepare(
      `UPDATE email_otp_codes SET consumed_at = ? WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL`
    )
    .run(now, params.userId, params.purpose);

  const code = generateSixDigitOtp();
  const codeHash = hashOtpCode(params.userId, params.purpose, code);
  const otpId = newId('otp');
  const expiresAt = new Date(nowMs + OTP_TTL_MS).toISOString();

  await db
    .prepare(
      `INSERT INTO email_otp_codes
       (id, user_id, email, purpose, code_hash, attempts, max_attempts, expires_at, last_sent_at, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
    )
    .run(otpId, params.userId, emailNorm, params.purpose, codeHash, OTP_MAX_ATTEMPTS, expiresAt, now, now);

  if (testOtpObserver && (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true')) {
    testOtpObserver({ email: emailNorm, purpose: params.purpose, code });
  }

  return {
    otpId,
    email: emailNorm,
    fullName: params.fullName,
    purpose: params.purpose,
    code,
    expiresAt,
    cooldownSeconds: OTP_RESEND_COOLDOWN_MS / 1000,
  };
}

export async function deliverIssuedOtpEmail(record: CreatedOtpRecord): Promise<{
  deliveryChannel: string;
  deliveryError?: string;
}> {
  const content = buildOtpEmailContent({
    fullName: record.fullName,
    code: record.code,
    purpose: record.purpose,
  });
  const brand = getBrandContactConfig();
  const delivery = await sendTransactionalEmail({
    to: record.email,
    replyTo: brand.supportEmail,
    ...content,
    auditContext: {
      category: 'general',
      recipientName: record.fullName,
      actorName: record.purpose === 'reset_password' ? 'Auth Password Reset' : 'Auth Email Verification',
    },
  });
  const observedTestDelivery =
    Boolean(testOtpObserver) &&
    (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') &&
    delivery.channel === 'dev_console';
  return {
    deliveryChannel: delivery.channel,
    deliveryError:
      delivery.delivered || observedTestDelivery
        ? undefined
        : delivery.error || 'Email provider did not accept the message.',
  };
}

async function invalidateUndeliveredOtp(db: DbClient, otpId: string): Promise<void> {
  if (db.dialect === 'postgres' && !db.rlsContext) {
    await db.prepare(`SELECT * FROM public.auth_consume_or_increment_otp(?, 'consume')`).get(otpId);
    return;
  }
  await db
    .prepare(`UPDATE email_otp_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL`)
    .run(nowIso(), otpId);
}

/**
 * Invalidates an issued OTP record if downstream email delivery fails so the user can retry immediately.
 */
export async function invalidateEmailOtpById(db: DbClient, otpId: string): Promise<void> {
  return invalidateUndeliveredOtp(db, otpId);
}

export async function issueEmailOtp(
  db: DbClient,
  params: {
    userId: string;
    email: string;
    fullName: string;
    purpose: OtpPurpose;
    bypassCooldown?: boolean;
  }
): Promise<{
  otpId: string;
  expiresAt: string;
  cooldownSeconds: number;
  deliveryChannel: string;
  deliveryError?: string;
}> {
  const created = await createEmailOtpRecord(db, params);
  const delivery = await deliverIssuedOtpEmail(created);
  if (delivery.deliveryError) {
    await invalidateUndeliveredOtp(db, created.otpId);
  }

  return {
    otpId: created.otpId,
    expiresAt: created.expiresAt,
    cooldownSeconds: created.cooldownSeconds,
    deliveryChannel: delivery.deliveryChannel,
    deliveryError: delivery.deliveryError,
  };
}

export async function verifyEmailOtp(
  db: DbClient,
  params: {
    email: string;
    purpose: OtpPurpose;
    code: string;
  }
): Promise<{ otpId: string; userId: string; email: string }> {
  const emailNorm = params.email.trim().toLowerCase();
  const cleanCode = params.code.trim();

  if (!/^\d{6}$/.test(cleanCode)) {
    throw new DomainError('Please enter a valid 6-digit numeric verification code.', 400, 'OTP_FORMAT');
  }

  const row = (db.dialect === 'postgres' && !db.rlsContext
    ? await db.prepare(`SELECT * FROM public.auth_get_active_email_otp(?, ?)`).get(emailNorm, params.purpose)
    : await db
        .prepare(
          `SELECT id, user_id, email, code_hash, attempts, max_attempts, expires_at
           FROM email_otp_codes
           WHERE LOWER(email) = ? AND purpose = ? AND consumed_at IS NULL
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(emailNorm, params.purpose)) as
    | {
        id: string;
        user_id: string;
        email: string;
        code_hash: string;
        attempts: number;
        max_attempts: number;
        expires_at: string;
      }
    | undefined;

  if (!row) {
    throw new DomainError('Verification code is invalid or expired. Please request a new code.', 400, 'OTP_INVALID');
  }

  if (new Date(row.expires_at).getTime() <= Date.now()) {
    if (db.dialect === 'postgres' && !db.rlsContext) {
      await db.prepare(`SELECT * FROM public.auth_consume_or_increment_otp(?, 'expire')`).get(row.id);
    } else {
      await db.prepare(`UPDATE email_otp_codes SET consumed_at = ? WHERE id = ?`).run(nowIso(), row.id);
    }
    throw new DomainError('This verification code has expired. Please request a new code.', 400, 'OTP_EXPIRED');
  }

  const maxAttempts = Number(row.max_attempts || OTP_MAX_ATTEMPTS);
  const currentAttempts = Number(row.attempts || 0);
  if (currentAttempts >= maxAttempts) {
    if (db.dialect === 'postgres' && !db.rlsContext) {
      await db.prepare(`SELECT * FROM public.auth_consume_or_increment_otp(?, 'expire')`).get(row.id);
    } else {
      await db.prepare(`UPDATE email_otp_codes SET consumed_at = ? WHERE id = ?`).run(nowIso(), row.id);
    }
    throw new DomainError('Maximum verification attempts reached. Please request a new code.', 429, 'OTP_MAX_ATTEMPTS');
  }

  const candidateHash = hashOtpCode(row.user_id, params.purpose, cleanCode);
  const a = Buffer.from(candidateHash, 'utf8');
  const b = Buffer.from(row.code_hash, 'utf8');
  const matched = a.length === b.length && crypto.timingSafeEqual(a, b);

  if (!matched) {
    if (db.dialect === 'postgres' && !db.rlsContext) {
      const incRes = (await db
        .prepare(`SELECT * FROM public.auth_consume_or_increment_otp(?, 'increment_attempt')`)
        .get(row.id)) as { new_attempts?: number; max_attempts?: number; consumed?: boolean } | undefined;
      const nextAttempts = Number(incRes?.new_attempts ?? currentAttempts + 1);
      const effMax = Number(incRes?.max_attempts ?? maxAttempts);
      if (incRes?.consumed || nextAttempts >= effMax) {
        throw new DomainError(
          'Too many incorrect verification attempts. This code has been invalidated — please request a new one.',
          429,
          'OTP_MAX_ATTEMPTS'
        );
      }
      throw new DomainError(
        `Incorrect verification code. ${effMax - nextAttempts} attempt(s) remaining.`,
        400,
        'OTP_MISMATCH'
      );
    }

    const nextAttempts = currentAttempts + 1;
    if (nextAttempts >= maxAttempts) {
      await db
        .prepare(`UPDATE email_otp_codes SET attempts = ?, consumed_at = ? WHERE id = ?`)
        .run(nextAttempts, nowIso(), row.id);
      throw new DomainError(
        'Too many incorrect verification attempts. This code has been invalidated — please request a new one.',
        429,
        'OTP_MAX_ATTEMPTS'
      );
    }

    await db.prepare(`UPDATE email_otp_codes SET attempts = ? WHERE id = ?`).run(nextAttempts, row.id);
    throw new DomainError(
      `Incorrect verification code. ${maxAttempts - nextAttempts} attempt(s) remaining.`,
      400,
      'OTP_MISMATCH'
    );
  }

  // Single-use: mark consumed atomically so parallel requests cannot double-redeem the same OTP
  if (db.dialect === 'postgres' && !db.rlsContext) {
    const consumeRpc = (await db
      .prepare(`SELECT * FROM public.auth_consume_or_increment_otp(?, 'consume')`)
      .get(row.id)) as { updated?: boolean } | undefined;
    if (!consumeRpc?.updated) {
      throw new DomainError('Verification code is invalid or expired. Please request a new code.', 400, 'OTP_INVALID');
    }
  } else {
    const consumeRes = await db
      .prepare(`UPDATE email_otp_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL`)
      .run(nowIso(), row.id);
    if (Number(consumeRes.changes || 0) === 0) {
      throw new DomainError('Verification code is invalid or expired. Please request a new code.', 400, 'OTP_INVALID');
    }
  }
  return { otpId: row.id, userId: row.user_id, email: row.email };
}
