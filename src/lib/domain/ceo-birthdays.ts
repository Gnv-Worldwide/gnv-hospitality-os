import { newId, nowIso, withPlatformAdminTransaction, type DbClient } from '@/lib/db/client';
import { getPublicBrandBaseUrl } from '@/lib/brand/assets';
import { getBrandContactConfig } from '@/lib/config/brand-contact';
import { isPlaceholderPublicSignupEmail } from '@/lib/auth/identity-validation';
import { recordAuditLog } from '@/lib/domain/audit';
import {
  CEO_BIRTHDAY_LAGOS_HOUR,
  getCelebrationDateForYear,
  getLagosDateTimeParts,
  isLeapYear,
  isWithinLagosBirthdayWindow,
  LAGOS_TIMEZONE,
  validateCeoDateOfBirth,
  type CeoDobValidationResult,
  type LagosDateTimeParts,
} from '@/lib/domain/ceo-birthday-validation';
import {
  getEmailIdentityForPurpose,
  sendTransactionalEmail,
  type SendEmailInput,
  type SendEmailResult,
} from '@/lib/email/mailer';

export {
  CEO_BIRTHDAY_LAGOS_HOUR,
  getCelebrationDateForYear,
  getLagosDateTimeParts,
  isLeapYear,
  isWithinLagosBirthdayWindow,
  LAGOS_TIMEZONE,
  validateCeoDateOfBirth,
  type CeoDobValidationResult,
  type LagosDateTimeParts,
};
export const CEO_BIRTHDAY_MAX_ATTEMPTS = 3;
export const CEO_BIRTHDAY_PROCESSING_LEASE_MS = 10 * 60_000;

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidDeliverableEmail(email: string): boolean {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || clean.length > 254) return false;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) return false;
  if (clean.endsWith('.local') || clean.endsWith('.invalid')) return false;
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production') {
    if (isPlaceholderPublicSignupEmail(clean)) return false;
  }
  return true;
}

export function buildCeoBirthdayEmailPayload(params: {
  ceoName: string;
  businessName: string;
  celebrationYear: number;
  unsubscribeToken?: string;
}): { subject: string; text: string; html: string } {
  const brand = getBrandContactConfig();
  const baseUrl = getPublicBrandBaseUrl();
  const ceoNameClean = String(params.ceoName || 'Valued Partner').trim() || 'Valued Partner';
  const bizNameClean = String(params.businessName || 'your hospitality business').trim();
  const firstName = ceoNameClean.split(/\s+/)[0] || ceoNameClean;

  const subject = `Happy Birthday, ${firstName}! Warm Wishes from ${brand.brandName} & GNV Worldwide`;
  const ceoPortalUrl = `${baseUrl}/ceo`;
  const preferencesUrl = `${baseUrl}/ceo?tab=settings`;
  const unsubscribeUrl = params.unsubscribeToken
    ? `${baseUrl}/api/public/email-preferences?token=${encodeURIComponent(params.unsubscribeToken)}&scope=birthday`
    : preferencesUrl;

  const text = [
    `Dear ${ceoNameClean},`,
    '',
    `Warmest Birthday Wishes from everyone at GNV Worldwide and ${brand.brandName}!`,
    '',
    `Thank you for leading ${bizNameClean} with vision, excellence, and hospitality. Today, we celebrate you and wish you continued growth, remarkable guest experiences, and a joyous year ahead.`,
    '',
    `CEO Command Portal: ${ceoPortalUrl}`,
    `Manage birthday & email preferences: ${preferencesUrl}`,
    `Unsubscribe from CEO birthday greetings: ${unsubscribeUrl}`,
    '',
    `With warm regards,`,
    `GNV Worldwide / ${brand.brandName}`,
    `${brand.supportEmail}`,
  ].join('\n');

  const safeName = escapeHtml(ceoNameClean);
  const safeBiz = escapeHtml(bizNameClean);
  const safeBrand = escapeHtml(brand.brandName);
  const safeYear = escapeHtml(String(params.celebrationYear));
  const safeSupport = escapeHtml(brand.supportEmail);

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#0f172a;font-family:Inter,Segoe UI,Arial,sans-serif;color:#e2e8f0;">
  <div style="max-width:600px;margin:28px auto;background:#111827;border:1px solid #1e293b;border-radius:16px;overflow:hidden;">
    <div style="background:linear-gradient(135deg,#0284c7,#10b981);padding:26px 28px;text-align:left;color:#ffffff;">
      <div style="font-size:11px;letter-spacing:1.6px;text-transform:uppercase;font-weight:700;opacity:0.92;">GNV WORLDWIDE • ${safeBrand}</div>
      <h1 style="margin:8px 0 0;font-size:24px;line-height:1.25;font-weight:800;">Happy Birthday, ${escapeHtml(firstName)}!</h1>
    </div>
    <div style="padding:28px;font-size:14px;line-height:1.7;color:#cbd5e1;">
      <p style="margin-top:0;">Dear <strong>${safeName}</strong>,</p>
      <p>
        All of us at <strong>GNV Worldwide</strong> and <strong>${safeBrand}</strong> extend our warmest wishes on your birthday in <strong>${safeYear}</strong>.
      </p>
      <p>
        Thank you for your leadership and commitment to hospitality excellence at <strong>${safeBiz}</strong>. We are honoured to partner with you every day and wish you joy, good health, and continued success in the year ahead.
      </p>
      <div style="margin:24px 0;">
        <a href="${escapeHtml(ceoPortalUrl)}" style="display:inline-block;background:#0284c7;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;font-size:13px;">
          Open CEO Command Portal
        </a>
      </div>
      <p style="font-size:12px;color:#94a3b8;margin-bottom:0;">
        With warm regards,<br/>
        <strong>GNV Worldwide • ${safeBrand}</strong><br/>
        Support: <a href="mailto:${safeSupport}" style="color:#38bdf8;text-decoration:none;">${safeSupport}</a>
      </p>
    </div>
    <div style="background:#0b1120;border-top:1px solid #1e293b;padding:16px 28px;font-size:11px;color:#64748b;">
      <span>Sent automatically at 7:00 AM Africa/Lagos • </span>
      <a href="${escapeHtml(preferencesUrl)}" style="color:#38bdf8;text-decoration:none;">Manage Birthday Preferences</a>
      <span> • </span>
      <a href="${escapeHtml(unsubscribeUrl)}" style="color:#94a3b8;text-decoration:underline;">Unsubscribe from Birthday Greetings</a>
    </div>
  </div>
</body>
</html>`;

  return { subject, text, html };
}

export interface CeoBirthdaySweepCandidateResult {
  businessId: string;
  userId: string;
  status: 'sent' | 'retrying' | 'failed' | 'skipped';
  celebrationDate: string;
  reason?: string;
  error?: string;
}

export interface CeoBirthdaySweepSummary {
  skippedBeforeWindow: boolean;
  dryRun: boolean;
  lagosDate: string;
  lagosTime: string;
  celebrationYear: number;
  eligibleCount: number;
  sentCount: number;
  retriedCount: number;
  skippedAlreadySent: number;
  skippedOptedOut: number;
  skippedInvalidOrUnverified: number;
  failedCount: number;
  results: CeoBirthdaySweepCandidateResult[];
}

interface CandidateRow {
  business_id: string;
  business_name: string;
  business_status: string;
  user_id: string;
  email: string;
  full_name: string;
  portal_type: string;
  is_active: number;
  email_verified: number;
  date_of_birth: string | null;
  birthday_greetings_enabled: number | null;
  contact_suppressed: number | null;
  allow_product_updates: number | null;
  allow_marketing: number | null;
  unsubscribe_token: string | null;
}

interface ExistingGreetingRow {
  id: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  next_retry_at: string | null;
  lease_token: string;
  lease_expires_at: string | null;
}

interface DeliveredLogRow {
  id: string;
  provider: string;
  provider_message_id: string;
  accepted_at: string | null;
  created_at: string;
}

async function runWithPlatformAccess<T>(db: DbClient, fn: (exec: DbClient) => Promise<T>): Promise<T> {
  if (db.dialect === 'postgres' && db.rlsContext !== 'platform') {
    return withPlatformAdminTransaction('gnv_cron_birthdays', fn);
  }
  return fn(db);
}

/**
 * Daily CEO Birthday Greeting sweep anchored to Africa/Lagos (WAT, UTC+1).
 * - Runs on or after 7:00 AM Africa/Lagos unless explicitly bypassed for manual execution.
 * - Enforces at most 1 greeting per eligible CEO per birthday year via DB UNIQUE constraint
 *   (business_id, user_id, celebration_year).
 * - Uses verified Resend email identity and logs delivery state + transient retries.
 * - Never holds DB transactions across external network calls.
 */
export async function runCeoBirthdayGreetingSweep(
  db: DbClient,
  options?: {
    referenceDate?: Date;
    bypassTimeWindowCheck?: boolean;
    dryRun?: boolean;
    sendEmailFn?: (input: SendEmailInput) => Promise<SendEmailResult>;
    backoffBaseMs?: number;
    processingLeaseMs?: number;
  }
): Promise<CeoBirthdaySweepSummary> {
  const refDate = options?.referenceDate ? new Date(options.referenceDate) : new Date();
  const dryRun = Boolean(options?.dryRun);
  const lagos = getLagosDateTimeParts(refDate);
  const refIso = refDate.toISOString();
  const leaseMs = Math.max(1_000, options?.processingLeaseMs ?? CEO_BIRTHDAY_PROCESSING_LEASE_MS);
  const newLeaseExpiresAt = new Date(refDate.getTime() + leaseMs).toISOString();

  const summary: CeoBirthdaySweepSummary = {
    skippedBeforeWindow: false,
    dryRun,
    lagosDate: lagos.isoDate,
    lagosTime: lagos.timestampLabel,
    celebrationYear: lagos.year,
    eligibleCount: 0,
    sentCount: 0,
    retriedCount: 0,
    skippedAlreadySent: 0,
    skippedOptedOut: 0,
    skippedInvalidOrUnverified: 0,
    failedCount: 0,
    results: [],
  };

  if (!options?.bypassTimeWindowCheck && lagos.hour < CEO_BIRTHDAY_LAGOS_HOUR) {
    summary.skippedBeforeWindow = true;
    return summary;
  }

  // Phase 1: Query active business owners & prepare atomic delivery leases inside short platform transaction
  const candidatesToDispatch: Array<{
    greetingId: string;
    leaseToken: string;
    attemptNumber: number;
    wasRetry: boolean;
    businessId: string;
    businessName: string;
    userId: string;
    email: string;
    ceoName: string;
    celebrationDate: string;
    unsubscribeToken: string;
  }> = [];

  await runWithPlatformAccess(db, async (tx) => {
    const rows = (await tx
      .prepare(
        `SELECT b.id AS business_id,
                b.name AS business_name,
                b.status AS business_status,
                u.id AS user_id,
                u.email,
                u.full_name,
                u.portal_type,
                u.is_active,
                u.email_verified,
                p.date_of_birth,
                p.birthday_greetings_enabled,
                bec.suppressed AS contact_suppressed,
                bec.allow_product_updates,
                bec.allow_marketing,
                bec.unsubscribe_token
         FROM businesses b
         JOIN users u ON u.id = b.owner_user_id
         JOIN ceo_birthday_profiles p
           ON p.business_id = b.id AND p.user_id = u.id
         LEFT JOIN business_email_contacts bec
           ON bec.business_id = b.id AND LOWER(bec.email) = LOWER(u.email)
         WHERE p.date_of_birth IS NOT NULL AND p.date_of_birth != ''`
      )
      .all()) as CandidateRow[];

    for (const row of rows) {
      const dob = String(row.date_of_birth || '').trim();
      const dobCheck = validateCeoDateOfBirth(dob, refDate);
      if (!dobCheck.valid) {
        continue;
      }

      const celebration = getCelebrationDateForYear(dobCheck.normalizedDate, lagos.year);
      if (!celebration || celebration.month !== lagos.month || celebration.day !== lagos.day) {
        continue;
      }

      // Inactive / archived / suspended / deleted businesses or non-CEO accounts are skipped safely
      if (
        row.business_status !== 'active' ||
        row.portal_type !== 'ceo' ||
        Number(row.is_active ?? 0) !== 1
      ) {
        summary.skippedInvalidOrUnverified += 1;
        summary.results.push({
          businessId: row.business_id,
          userId: row.user_id,
          status: 'skipped',
          celebrationDate: celebration.celebrationDate,
          reason: 'inactive_or_archived_account',
        });
        continue;
      }

      // Require verified & syntactically deliverable email
      if (Number(row.email_verified ?? 0) !== 1 || !isValidDeliverableEmail(row.email)) {
        summary.skippedInvalidOrUnverified += 1;
        summary.results.push({
          businessId: row.business_id,
          userId: row.user_id,
          status: 'skipped',
          celebrationDate: celebration.celebrationDate,
          reason: Number(row.email_verified ?? 0) !== 1 ? 'unverified_email' : 'invalid_email',
        });
        continue;
      }

      // Explicit & independent consent rules:
      // 1) Explicit CEO birthday greeting opt-out must be respected independently.
      // 2) Email suppression (hard bounce/complaint) stops delivery cleanly.
      // 3) General promotional/marketing opt-out (allow_marketing = 0) must never be silently overridden.
      const bdayEnabled = Number(row.birthday_greetings_enabled ?? 1) === 1;
      const isSuppressed = Number(row.contact_suppressed ?? 0) === 1;
      const marketingOptOut = row.allow_marketing !== null && Number(row.allow_marketing) === 0;

      if (!bdayEnabled || isSuppressed || marketingOptOut) {
        summary.skippedOptedOut += 1;
        summary.results.push({
          businessId: row.business_id,
          userId: row.user_id,
          status: 'skipped',
          celebrationDate: celebration.celebrationDate,
          reason: !bdayEnabled
            ? 'birthday_preference_opt_out'
            : isSuppressed
              ? 'email_suppressed'
              : 'marketing_opt_out',
        });
        continue;
      }

      summary.eligibleCount += 1;

      const existing = (await tx
        .prepare(
          `SELECT id, status, attempt_count, max_attempts, next_retry_at, lease_token, lease_expires_at
           FROM ceo_birthday_greetings
           WHERE business_id = ? AND user_id = ? AND celebration_year = ?
           LIMIT 1`
        )
        .get(row.business_id, row.user_id, lagos.year)) as ExistingGreetingRow | undefined;

      if (existing) {
        if (existing.status === 'sent' || existing.status === 'skipped') {
          summary.skippedAlreadySent += 1;
          summary.results.push({
            businessId: row.business_id,
            userId: row.user_id,
            status: 'skipped',
            celebrationDate: celebration.celebrationDate,
            reason: `already_${existing.status}`,
          });
          continue;
        }

        if (existing.status === 'processing') {
          // Active unexpired processing lease -> another concurrent worker owns dispatch
          if (!existing.lease_expires_at || existing.lease_expires_at > refIso) {
            summary.skippedAlreadySent += 1;
            summary.results.push({
              businessId: row.business_id,
              userId: row.user_id,
              status: 'skipped',
              celebrationDate: celebration.celebrationDate,
              reason: 'already_processing',
            });
            continue;
          }

          // Expired lease (prior worker timed out or crashed mid-dispatch):
          // Check email_delivery_logs BEFORE reclaiming so accepted emails are NEVER duplicated.
          const keyPrefix = `bday-${row.business_id}-${row.user_id}-${lagos.year}-%`;
          const alreadyAccepted = (await tx
            .prepare(
              `SELECT id, provider, provider_message_id, accepted_at, created_at
               FROM email_delivery_logs
               WHERE business_id = ? AND idempotency_key LIKE ? AND status IN ('accepted', 'delivered')
               ORDER BY created_at DESC
               LIMIT 1`
            )
            .get(row.business_id, keyPrefix)) as DeliveredLogRow | undefined;

          if (alreadyAccepted) {
            if (!dryRun) {
              await tx
                .prepare(
                  `UPDATE ceo_birthday_greetings
                   SET status = 'sent',
                       attempt_count = CASE WHEN attempt_count = 0 THEN 1 ELSE attempt_count END,
                       provider = COALESCE(NULLIF(provider, ''), ?),
                       provider_message_id = COALESCE(NULLIF(provider_message_id, ''), ?),
                       sent_at = COALESCE(sent_at, ?),
                       lease_token = '',
                       lease_expires_at = NULL,
                       last_error = '',
                       updated_at = ?
                   WHERE id = ? AND status = 'processing' AND lease_token = ?`
                )
                .run(
                  alreadyAccepted.provider || 'resend',
                  alreadyAccepted.provider_message_id || '',
                  alreadyAccepted.accepted_at || alreadyAccepted.created_at || nowIso(),
                  nowIso(),
                  existing.id,
                  existing.lease_token || ''
                );
            }
            summary.skippedAlreadySent += 1;
            summary.results.push({
              businessId: row.business_id,
              userId: row.user_id,
              status: 'skipped',
              celebrationDate: celebration.celebrationDate,
              reason: 'reconciled_prior_acceptance',
            });
            continue;
          }

          const recoveryAttempt = existing.attempt_count + 1;
          if (recoveryAttempt > existing.max_attempts) {
            if (!dryRun) {
              await tx
                .prepare(
                  `UPDATE ceo_birthday_greetings
                   SET status = 'failed', lease_token = '', lease_expires_at = NULL,
                       last_error = COALESCE(NULLIF(last_error, ''), 'Processing lease expired and max attempts reached.'),
                       updated_at = ?
                   WHERE id = ? AND status = 'processing' AND lease_token = ?`
                )
                .run(nowIso(), existing.id, existing.lease_token || '');
            }
            summary.skippedAlreadySent += 1;
            summary.results.push({
              businessId: row.business_id,
              userId: row.user_id,
              status: 'skipped',
              celebrationDate: celebration.celebrationDate,
              reason: 'max_attempts_exhausted',
            });
            continue;
          }

          const reclaimedToken = newId('lease');
          if (!dryRun) {
            const reclaimed = await tx
              .prepare(
                `UPDATE ceo_birthday_greetings
                 SET status = 'processing',
                     lease_token = ?,
                     lease_expires_at = ?,
                     recipient_email = ?,
                     recipient_name = ?,
                     business_name = ?,
                     updated_at = ?
                 WHERE id = ? AND status = 'processing' AND lease_token = ?`
              )
              .run(
                reclaimedToken,
                newLeaseExpiresAt,
                row.email.trim().toLowerCase(),
                row.full_name,
                row.business_name,
                nowIso(),
                existing.id,
                existing.lease_token || ''
              );
            if (Number(reclaimed.changes || 0) === 0) {
              summary.skippedAlreadySent += 1;
              continue;
            }
          }

          candidatesToDispatch.push({
            greetingId: existing.id,
            leaseToken: reclaimedToken,
            attemptNumber: recoveryAttempt,
            wasRetry: true,
            businessId: row.business_id,
            businessName: row.business_name,
            userId: row.user_id,
            email: row.email.trim().toLowerCase(),
            ceoName: row.full_name,
            celebrationDate: celebration.celebrationDate,
            unsubscribeToken: row.unsubscribe_token || '',
          });
          continue;
        }

        if (existing.attempt_count >= existing.max_attempts) {
          summary.skippedAlreadySent += 1;
          summary.results.push({
            businessId: row.business_id,
            userId: row.user_id,
            status: 'skipped',
            celebrationDate: celebration.celebrationDate,
            reason: 'max_attempts_exhausted',
          });
          continue;
        }
        if (
          existing.status === 'retrying' &&
          existing.next_retry_at &&
          existing.next_retry_at > refIso
        ) {
          summary.skippedAlreadySent += 1;
          summary.results.push({
            businessId: row.business_id,
            userId: row.user_id,
            status: 'skipped',
            celebrationDate: celebration.celebrationDate,
            reason: 'retry_backoff_pending',
          });
          continue;
        }

        const retryLeaseToken = newId('lease');
        if (!dryRun) {
          const claimed = await tx
            .prepare(
              `UPDATE ceo_birthday_greetings
               SET status = 'processing', lease_token = ?, lease_expires_at = ?,
                   recipient_email = ?, recipient_name = ?, business_name = ?, updated_at = ?
               WHERE id = ? AND status IN ('retrying', 'failed') AND attempt_count < max_attempts`
            )
            .run(
              retryLeaseToken,
              newLeaseExpiresAt,
              row.email.trim().toLowerCase(),
              row.full_name,
              row.business_name,
              nowIso(),
              existing.id
            );
          if (Number(claimed.changes || 0) === 0) {
            summary.skippedAlreadySent += 1;
            continue;
          }
        }

        candidatesToDispatch.push({
          greetingId: existing.id,
          leaseToken: retryLeaseToken,
          attemptNumber: existing.attempt_count + 1,
          wasRetry: true,
          businessId: row.business_id,
          businessName: row.business_name,
          userId: row.user_id,
          email: row.email.trim().toLowerCase(),
          ceoName: row.full_name,
          celebrationDate: celebration.celebrationDate,
          unsubscribeToken: row.unsubscribe_token || '',
        });
        continue;
      }

      const greetingId = newId('bday');
      const initialLeaseToken = newId('lease');
      if (!dryRun) {
        const inserted = await tx
          .prepare(
            `INSERT INTO ceo_birthday_greetings
             (id, business_id, user_id, celebration_year, celebration_date, recipient_email, recipient_name,
              business_name, status, attempt_count, max_attempts, lease_token, lease_expires_at,
              scheduled_for_lagos_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'processing', 0, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (business_id, user_id, celebration_year) DO NOTHING`
          )
          .run(
            greetingId,
            row.business_id,
            row.user_id,
            lagos.year,
            celebration.celebrationDate,
            row.email.trim().toLowerCase(),
            row.full_name,
            row.business_name,
            CEO_BIRTHDAY_MAX_ATTEMPTS,
            initialLeaseToken,
            newLeaseExpiresAt,
            lagos.timestampLabel,
            nowIso(),
            nowIso()
          );
        if (Number(inserted.changes || 0) === 0) {
          summary.skippedAlreadySent += 1;
          continue;
        }
      }

      candidatesToDispatch.push({
        greetingId,
        leaseToken: initialLeaseToken,
        attemptNumber: 1,
        wasRetry: false,
        businessId: row.business_id,
        businessName: row.business_name,
        userId: row.user_id,
        email: row.email.trim().toLowerCase(),
        ceoName: row.full_name,
        celebrationDate: celebration.celebrationDate,
        unsubscribeToken: row.unsubscribe_token || '',
      });
    }
  });

  if (dryRun) {
    for (const c of candidatesToDispatch) {
      summary.results.push({
        businessId: c.businessId,
        userId: c.userId,
        status: 'sent',
        celebrationDate: c.celebrationDate,
        reason: 'dry_run',
      });
    }
    return summary;
  }

  // Phase 2: Send personalized birthday emails OUTSIDE database transactions
  const sendFn = options?.sendEmailFn || sendTransactionalEmail;
  const identity = getEmailIdentityForPurpose('general');
  const retryBaseMs = Math.max(0, options?.backoffBaseMs ?? 15 * 60_000);

  for (const cand of candidatesToDispatch) {
    const rendered = buildCeoBirthdayEmailPayload({
      ceoName: cand.ceoName,
      businessName: cand.businessName,
      celebrationYear: lagos.year,
      unsubscribeToken: cand.unsubscribeToken || undefined,
    });

    let sendRes: SendEmailResult;
    try {
      sendRes = await sendFn({
        to: cand.email,
        from: identity.from,
        replyTo: identity.replyTo,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        retries: 1,
        auditContext: {
          businessId: cand.businessId,
          category: 'general',
          recipientName: cand.ceoName,
          actorName: 'GNV Birthday Scheduler',
          idempotencyKey: `bday-${cand.businessId}-${cand.userId}-${lagos.year}-a${cand.attemptNumber}`,
        },
      });
    } catch (err) {
      sendRes = {
        delivered: false,
        deliveryState: 'failed',
        channel: 'failed',
        error: err instanceof Error ? err.message : 'Birthday email dispatch failed.',
      };
    }

    // Phase 3: Record final status / retry schedule atomically
    await runWithPlatformAccess(db, async (tx) => {
      const doneAt = nowIso();
      if (sendRes.delivered) {
        await tx
          .prepare(
            `UPDATE ceo_birthday_greetings
             SET status = 'sent',
                 attempt_count = ?,
                 provider = ?,
                 provider_message_id = ?,
                 last_error = '',
                 next_retry_at = NULL,
                 lease_token = '',
                 lease_expires_at = NULL,
                 sent_at = ?,
                 updated_at = ?
             WHERE id = ? AND lease_token = ?`
          )
          .run(
            cand.attemptNumber,
            sendRes.channel,
            sendRes.messageId || '',
            doneAt,
            doneAt,
            cand.greetingId,
            cand.leaseToken
          );

        await recordAuditLog(tx, {
          businessId: cand.businessId,
          actorUserId: null,
          actorName: 'GNV Birthday Scheduler',
          action: 'ceo_birthday_greeting_sent',
          entityType: 'ceo_birthday_greeting',
          entityId: cand.greetingId,
          newValue: {
            celebrationYear: lagos.year,
            celebrationDate: cand.celebrationDate,
            channel: sendRes.channel,
            attemptNumber: cand.attemptNumber,
          },
        });
      } else {
        const exhausted = cand.attemptNumber >= CEO_BIRTHDAY_MAX_ATTEMPTS;
        const nextStatus = exhausted ? 'failed' : 'retrying';
        const nextRetryAt = exhausted
          ? null
          : new Date(refDate.getTime() + retryBaseMs * cand.attemptNumber).toISOString();
        const cleanError = (sendRes.error || 'Provider rejected or unavailable.').slice(0, 400);

        await tx
          .prepare(
            `UPDATE ceo_birthday_greetings
             SET status = ?,
                 attempt_count = ?,
                 provider = ?,
                 last_error = ?,
                 next_retry_at = ?,
                 lease_token = '',
                 lease_expires_at = NULL,
                 updated_at = ?
             WHERE id = ? AND lease_token = ?`
          )
          .run(
            nextStatus,
            cand.attemptNumber,
            sendRes.channel,
            cleanError,
            nextRetryAt,
            doneAt,
            cand.greetingId,
            cand.leaseToken
          );

        await recordAuditLog(tx, {
          businessId: cand.businessId,
          actorUserId: null,
          actorName: 'GNV Birthday Scheduler',
          action: 'ceo_birthday_greeting_failed',
          entityType: 'ceo_birthday_greeting',
          entityId: cand.greetingId,
          newValue: {
            celebrationYear: lagos.year,
            celebrationDate: cand.celebrationDate,
            status: nextStatus,
            attemptNumber: cand.attemptNumber,
            error: cleanError,
          },
        });
      }
    });

    if (sendRes.delivered) {
      summary.sentCount += 1;
      if (cand.wasRetry) summary.retriedCount += 1;
      summary.results.push({
        businessId: cand.businessId,
        userId: cand.userId,
        status: 'sent',
        celebrationDate: cand.celebrationDate,
      });
    } else {
      const exhausted = cand.attemptNumber >= CEO_BIRTHDAY_MAX_ATTEMPTS;
      summary.failedCount += 1;
      summary.results.push({
        businessId: cand.businessId,
        userId: cand.userId,
        status: exhausted ? 'failed' : 'retrying',
        celebrationDate: cand.celebrationDate,
        error: sendRes.error || 'Delivery failed.',
      });
    }
  }

  return summary;
}
