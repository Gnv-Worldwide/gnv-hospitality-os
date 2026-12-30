import crypto from 'node:crypto';
import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withTenantTransaction, withTransaction } from '@/lib/db/client';
import { withPlatformReadOrWrite } from '@/lib/auth/pg-auth-rpc';
import { recordAuditLog } from '@/lib/domain/audit';
import { getPublicBrandBaseUrl } from '@/lib/brand/assets';
import { getBrandContactConfig } from '@/lib/config/brand-contact';
import {
  DomainError,
  MAX_GUEST_ID_BASE64_CHARS,
  MAX_GUEST_ID_UPLOAD_BYTES,
  MAX_GUEST_ID_UPLOAD_LABEL,
  safeJsonParse,
} from '@/lib/utils/format';
import { inspectMaintenanceAttachmentMagicBytes } from '@/lib/storage/media';

const MAX_EMAIL_ATTACHMENTS_COUNT = 5;

async function runEmailCentrePlatformTx<T>(
  db: DbClient,
  actorUserId: string,
  fn: (exec: DbClient) => Promise<T>
): Promise<T> {
  if (db.dialect === 'postgres' && db.rlsContext && db.rlsContext !== 'platform') {
    throw new DomainError('Platform admin transaction context required for email centre operations.', 403, 'PLATFORM_CONTEXT_REQUIRED');
  }
  return withPlatformReadOrWrite(db, actorUserId, fn);
}

function sanitizeEmailAttachments(raw?: EmailAttachmentInput[]): EmailAttachmentInput[] {
  if (!raw || raw.length === 0) return [];
  if (!Array.isArray(raw)) {
    throw new DomainError('Invalid attachments payload.', 400, 'INVALID_ATTACHMENTS');
  }
  if (raw.length > MAX_EMAIL_ATTACHMENTS_COUNT) {
    throw new DomainError(
      `Maximum of ${MAX_EMAIL_ATTACHMENTS_COUNT} email attachments allowed per campaign.`,
      400,
      'TOO_MANY_ATTACHMENTS'
    );
  }
  let totalDecodedBytes = 0;
  const sanitized: EmailAttachmentInput[] = [];
  for (const item of raw) {
    const filename = String(item?.filename || 'attachment').replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'attachment';
    const rawBase64 = String(item?.contentBase64 || '').trim().replace(/\s+/g, '');
    if (!rawBase64 || !/^[A-Za-z0-9+/=]+$/.test(rawBase64)) {
      throw new DomainError(`Invalid attachment encoding for "${filename}".`, 400, 'INVALID_ATTACHMENT');
    }
    if (rawBase64.length > MAX_GUEST_ID_BASE64_CHARS) {
      throw new DomainError(
        `Attachment "${filename}" exceeds ${MAX_GUEST_ID_UPLOAD_LABEL} limit for email campaigns.`,
        400,
        'FILE_TOO_LARGE'
      );
    }
    const buf = Buffer.from(rawBase64, 'base64');
    if (buf.byteLength <= 0) {
      throw new DomainError(`Attachment "${filename}" is empty.`, 400, 'EMPTY_UPLOAD');
    }
    if (buf.byteLength > MAX_GUEST_ID_UPLOAD_BYTES) {
      throw new DomainError(
        `Attachment "${filename}" exceeds ${MAX_GUEST_ID_UPLOAD_LABEL} limit.`,
        400,
        'FILE_TOO_LARGE'
      );
    }
    totalDecodedBytes += buf.byteLength;
    if (totalDecodedBytes > MAX_GUEST_ID_UPLOAD_BYTES) {
      throw new DomainError(
        `Combined email attachments exceed the ${MAX_GUEST_ID_UPLOAD_LABEL} limit.`,
        413,
        'PAYLOAD_TOO_LARGE'
      );
    }
    const inspected = inspectMaintenanceAttachmentMagicBytes(buf);
    if (!inspected) {
      throw new DomainError(
        `Unsupported or unsafe email attachment "${filename}". Only PNG, JPEG, WebP images and PDF documents are permitted.`,
        400,
        'INVALID_FILE_CONTENT'
      );
    }
    sanitized.push({
      filename,
      contentBase64: rawBase64,
      contentType: inspected.mimeType,
    });
  }
  return sanitized;
}
import {
  EmailAttachmentInput,
  getDefaultFromAddress,
  getEmailProviderConfigStatus,
  sendTransactionalEmail,
} from './mailer';
import {
  EMAIL_CATEGORY_META,
  EmailCategory,
  renderBrandedPlatformEmail,
  SYSTEM_EMAIL_TEMPLATE_SEEDS,
} from './templates';

export interface PlatformEmailSettings {
  senderName: string;
  senderEmail: string;
  replyToEmail: string;
  supportEmail: string;
  footerText: string;
  reminderIntervals: number[];
  sendPostExpiryReminder: boolean;
  batchSize: number;
  rateLimitDelayMs: number;
  domainVerified: boolean;
}

const _brand = getBrandContactConfig();
const DEFAULT_EMAIL_SETTINGS: PlatformEmailSettings = {
  senderName: _brand.brandName,
  senderEmail: _brand.verifiedResendSenderEmail,
  replyToEmail: _brand.supportEmail,
  supportEmail: _brand.supportEmail,
  footerText: 'GNV Worldwide • HOSPITALITY OS • https://hospitalityos.ng • +234 9100788490',
  reminderIntervals: [30, 14, 7, 3, 1, 0],
  sendPostExpiryReminder: true,
  batchSize: 25,
  rateLimitDelayMs: 40,
  domainVerified: Boolean(process.env.RESEND_API_KEY?.trim()),
};

function getAppBaseUrl(): string {
  return getPublicBrandBaseUrl() || (process.env.NODE_ENV === 'production' ? 'https://hospitalityos.ng' : '');
}

export async function getPlatformEmailSettings(db: DbClient): Promise<PlatformEmailSettings> {
  const row = (await runEmailCentrePlatformTx(db, 'gnv_email_settings', (exec) =>
    exec
      .prepare(`SELECT value_json FROM platform_settings WHERE key = 'gnv_email_settings'`)
      .get()
  )) as { value_json: string } | undefined;
  const saved = row ? safeJsonParse<Partial<PlatformEmailSettings>>(row.value_json, {}) : {};
  const intervals = Array.isArray(saved.reminderIntervals)
    ? Array.from(
        new Set(
          saved.reminderIntervals
            .map((n) => Number(n))
            .filter((n) => Number.isFinite(n) && n >= 0 && n <= 365)
        )
      ).sort((a, b) => b - a)
    : DEFAULT_EMAIL_SETTINGS.reminderIntervals;

  return {
    ...DEFAULT_EMAIL_SETTINGS,
    ...saved,
    reminderIntervals: intervals.length > 0 ? intervals : DEFAULT_EMAIL_SETTINGS.reminderIntervals,
    batchSize: Math.max(1, Math.min(200, Number(saved.batchSize || DEFAULT_EMAIL_SETTINGS.batchSize))),
    rateLimitDelayMs: Math.max(0, Math.min(2000, Number(saved.rateLimitDelayMs ?? DEFAULT_EMAIL_SETTINGS.rateLimitDelayMs))),
  };
}

export async function updatePlatformEmailSettings(
  db: DbClient,
  input: Partial<PlatformEmailSettings> & { actorUserId: string; actorName: string }
): Promise<PlatformEmailSettings> {
  return runEmailCentrePlatformTx(db, input.actorUserId, async (exec) => {
  const current = await getPlatformEmailSettings(exec);
  const nextIntervals = Array.isArray(input.reminderIntervals)
    ? Array.from(
        new Set(
          input.reminderIntervals
            .map((n) => Number(n))
            .filter((n) => Number.isFinite(n) && n >= 0 && n <= 365)
        )
      ).sort((a, b) => b - a)
    : current.reminderIntervals;

  const next: PlatformEmailSettings = {
    senderName: (input.senderName ?? current.senderName).trim() || current.senderName,
    senderEmail: (input.senderEmail ?? current.senderEmail).trim().toLowerCase() || current.senderEmail,
    replyToEmail: (input.replyToEmail ?? current.replyToEmail).trim().toLowerCase() || current.replyToEmail,
    supportEmail: (input.supportEmail ?? current.supportEmail).trim().toLowerCase() || current.supportEmail,
    footerText: (input.footerText ?? current.footerText).trim() || current.footerText,
    reminderIntervals: nextIntervals.length > 0 ? nextIntervals : current.reminderIntervals,
    sendPostExpiryReminder:
      input.sendPostExpiryReminder !== undefined ? Boolean(input.sendPostExpiryReminder) : current.sendPostExpiryReminder,
    batchSize: input.batchSize !== undefined ? Math.max(1, Math.min(200, Number(input.batchSize))) : current.batchSize,
    rateLimitDelayMs:
      input.rateLimitDelayMs !== undefined
        ? Math.max(0, Math.min(2000, Number(input.rateLimitDelayMs)))
        : current.rateLimitDelayMs,
    domainVerified: input.domainVerified !== undefined ? Boolean(input.domainVerified) : current.domainVerified,
  };

  const now = nowIso();
  const existing = await exec.prepare(`SELECT key FROM platform_settings WHERE key = 'gnv_email_settings'`).get();
  if (existing) {
    await exec
      .prepare(
        `UPDATE platform_settings SET value_json = ?, updated_by_user_id = ?, updated_at = ? WHERE key = 'gnv_email_settings'`
      )
      .run(JSON.stringify(next), input.actorUserId, now);
  } else {
    await exec
      .prepare(
        `INSERT INTO platform_settings (key, value_json, updated_by_user_id, updated_at)
         VALUES ('gnv_email_settings', ?, ?, ?)`
      )
      .run(JSON.stringify(next), input.actorUserId, now);
  }

  await recordAuditLog(exec, {
    businessId: null,
    actorUserId: input.actorUserId,
    actorName: input.actorName,
    action: 'email_settings_updated',
    entityType: 'platform_settings',
    entityId: 'gnv_email_settings',
    newValue: next,
  });

  return next;
  });
}

export async function ensureDefaultEmailTemplates(db: DbClient): Promise<void> {
  await runEmailCentrePlatformTx(db, 'gnv_email_templates', async (exec) => {
    const existing = (await exec.prepare(`SELECT code FROM email_templates`).all()) as Array<{ code: string }>;
    const existingCodes = new Set(existing.map((r) => r.code));
    const now = nowIso();

    for (const tpl of SYSTEM_EMAIL_TEMPLATE_SEEDS) {
      if (existingCodes.has(tpl.code)) continue;
      await exec
        .prepare(
          `INSERT INTO email_templates
           (id, code, name, category, subject_template, heading_template, body_html_template, cta_label, cta_url, is_system, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          newId('etpl'),
          tpl.code,
          tpl.name,
          tpl.category,
          tpl.subjectTemplate,
          tpl.headingTemplate,
          tpl.bodyHtmlTemplate,
          tpl.ctaLabel,
          tpl.ctaUrl,
          now,
          now
        );
    }
  });
}

/**
 * Syncs primary business contact emails automatically from registered businesses & owners
 * without creating duplicates.
 */
export async function syncBusinessEmailDirectory(db: DbClient, specificBusinessId?: string): Promise<number> {
  const runSync = async (exec: DbClient) => {
    const where = specificBusinessId ? 'WHERE b.id = ?' : '';
    const args = specificBusinessId ? [specificBusinessId] : [];

    const businesses = (await exec
      .prepare(
        `SELECT b.id AS business_id, b.name AS business_name, bp.email AS profile_email,
                (SELECT u.email FROM employees e JOIN users u ON u.id = e.user_id
                 WHERE e.business_id = b.id AND (e.role = 'ceo' OR u.portal_type = 'ceo')
                 ORDER BY u.created_at ASC LIMIT 1) AS owner_email,
                (SELECT u.email_verified FROM employees e JOIN users u ON u.id = e.user_id
                 WHERE e.business_id = b.id AND (e.role = 'ceo' OR u.portal_type = 'ceo')
                 ORDER BY u.created_at ASC LIMIT 1) AS owner_verified
         FROM businesses b
         LEFT JOIN business_profiles bp ON bp.business_id = b.id
         ${where}`
      )
      .all(...args)) as Array<{
      business_id: string;
      business_name: string;
      profile_email: string | null;
      owner_email: string | null;
      owner_verified: number | null;
    }>;

    const now = nowIso();
    let synced = 0;

    for (const b of businesses) {
      const primaryEmail = (b.profile_email || b.owner_email || '').trim().toLowerCase();
      if (!primaryEmail) continue;

      const isVerified = Number(b.owner_verified ?? 0) === 1 ? 1 : 0;
      const existingPrimary = (await exec
        .prepare(
          `SELECT id, email FROM business_email_contacts
           WHERE business_id = ? AND (is_primary = 1 OR LOWER(email) = ?) LIMIT 1`
        )
        .get(b.business_id, primaryEmail)) as { id: string; email: string } | undefined;

      if (existingPrimary) {
        await exec
          .prepare(
            `UPDATE business_email_contacts
             SET email = ?, recipient_name = ?, email_verified = ?, is_primary = 1, updated_at = ?
             WHERE id = ?`
          )
          .run(primaryEmail, b.business_name, isVerified, now, existingPrimary.id);
      } else {
        await exec
          .prepare(
            `INSERT INTO business_email_contacts
             (id, business_id, email, recipient_name, is_primary, email_verified, allow_essential_notices, allow_security_notices, allow_product_updates, allow_marketing, suppressed, unsubscribe_token, created_at, updated_at)
             VALUES (?, ?, ?, ?, 1, ?, 1, 1, 1, 1, 0, ?, ?, ?)`
          )
          .run(
            newId('bec'),
            b.business_id,
            primaryEmail,
            b.business_name,
            isVerified,
            `unsub_${crypto.randomBytes(16).toString('hex')}`,
            now,
            now
          );
      }
      synced += 1;
    }

    return synced;
  };

  if (db.dialect === 'postgres') {
    if (db.rlsContext === 'customer' || db.rlsContext === 'rider') {
      throw new DomainError('Tenant or platform transaction context required for email directory sync.', 403, 'EMAIL_CONTEXT_REQUIRED');
    }
    if (!db.rlsContext && specificBusinessId) {
      return withTenantTransaction(specificBusinessId, runSync);
    }
    if (!db.rlsContext || (!specificBusinessId && db.rlsContext === 'tenant')) {
      return runEmailCentrePlatformTx(db, 'gnv_email_sync', runSync);
    }
  }
  return runSync(db);
}

export interface DirectoryEntry {
  contactId: string;
  businessId: string;
  businessName: string;
  email: string;
  isPrimary: boolean;
  emailVerified: boolean;
  accountStatus: string;
  registrationDate: string;
  subscriptionPlanCode: string;
  subscriptionPlanName: string;
  subscriptionStatus: string;
  subscriptionExpiryDate: string | null;
  allowProductUpdates: boolean;
  allowMarketing: boolean;
  suppressed: boolean;
  suppressionReason: string;
}

export async function listBusinessEmailDirectory(
  db: DbClient,
  filters?: {
    search?: string;
    plan?: string;
    status?: string;
    verified?: 'all' | 'verified' | 'unverified';
    regFrom?: string;
    regTo?: string;
    expFrom?: string;
    expTo?: string;
    primaryOnly?: boolean;
  }
): Promise<DirectoryEntry[]> {
  return runEmailCentrePlatformTx(db, 'gnv_email_directory', async (exec) => {
  await syncBusinessEmailDirectory(exec);

  const rows = (await exec
    .prepare(
      `SELECT bec.id AS contact_id, bec.business_id, bec.email, bec.is_primary, bec.email_verified,
              bec.allow_product_updates, bec.allow_marketing, bec.suppressed, bec.suppression_reason,
              b.name AS business_name, b.status AS account_status, b.created_at AS registration_date,
              s.plan_code, s.plan_name, s.status AS sub_status, s.expires_at AS sub_expires_at
       FROM business_email_contacts bec
       JOIN businesses b ON b.id = bec.business_id
       LEFT JOIN subscriptions s ON s.id = (
         SELECT s2.id FROM subscriptions s2 WHERE s2.business_id = b.id ORDER BY s2.created_at DESC LIMIT 1
       )
       ORDER BY b.created_at DESC, bec.is_primary DESC`
    )
    .all()) as Array<Record<string, unknown>>;

  let list: DirectoryEntry[] = rows.map((r) => ({
    contactId: String(r.contact_id),
    businessId: String(r.business_id),
    businessName: String(r.business_name),
    email: String(r.email),
    isPrimary: Number(r.is_primary) === 1,
    emailVerified: Number(r.email_verified) === 1,
    accountStatus: String(r.account_status || 'active'),
    registrationDate: String(r.registration_date || ''),
    subscriptionPlanCode: String(r.plan_code || 'essential'),
    subscriptionPlanName: String(r.plan_name || 'Essential'),
    subscriptionStatus: String(r.sub_status || 'pending_payment'),
    subscriptionExpiryDate: r.sub_expires_at ? String(r.sub_expires_at) : null,
    allowProductUpdates: Number(r.allow_product_updates ?? 1) === 1,
    allowMarketing: Number(r.allow_marketing ?? 1) === 1,
    suppressed: Number(r.suppressed ?? 0) === 1,
    suppressionReason: String(r.suppression_reason || ''),
  }));

  if (filters?.primaryOnly) {
    list = list.filter((x) => x.isPrimary);
  }
  if (filters?.search?.trim()) {
    const q = filters.search.trim().toLowerCase();
    list = list.filter(
      (x) =>
        x.businessName.toLowerCase().includes(q) ||
        x.email.toLowerCase().includes(q) ||
        x.businessId.toLowerCase().includes(q)
    );
  }
  if (filters?.plan) {
    list = list.filter((x) => x.subscriptionPlanCode === filters.plan);
  }
  if (filters?.status) {
    list = list.filter((x) => x.subscriptionStatus === filters.status);
  }
  if (filters?.verified === 'verified') {
    list = list.filter((x) => x.emailVerified);
  } else if (filters?.verified === 'unverified') {
    list = list.filter((x) => !x.emailVerified);
  }
  if (filters?.regFrom) {
    list = list.filter((x) => x.registrationDate.slice(0, 10) >= filters.regFrom!);
  }
  if (filters?.regTo) {
    list = list.filter((x) => x.registrationDate.slice(0, 10) <= filters.regTo!);
  }
  if (filters?.expFrom) {
    list = list.filter((x) => (x.subscriptionExpiryDate || '').slice(0, 10) >= filters.expFrom!);
  }
  if (filters?.expTo) {
    list = list.filter((x) => (x.subscriptionExpiryDate || '9999-12-31').slice(0, 10) <= filters.expTo!);
  }

  return list;
  });
}

export interface AudienceSelection {
  audienceType: 'all' | 'active' | 'expired' | 'expiring_soon' | 'plan' | 'selected';
  planCode?: string;
  businessIds?: string[];
  category: EmailCategory;
  onlyPrimary?: boolean;
}

export async function resolveCampaignAudienceContacts(db: DbClient, sel: AudienceSelection) {
  return runEmailCentrePlatformTx(db, 'gnv_email_audience', async (exec) => {
  const allContacts = await listBusinessEmailDirectory(exec, {
    primaryOnly: sel.onlyPrimary,
  });

  const isMandatory = EMAIL_CATEGORY_META[sel.category]?.isMandatory ?? true;

  return allContacts.filter((c) => {
    // Hard bounced / complained addresses are always excluded
    if (c.suppressed) return false;
    // Optional marketing / product updates respect opt-out preferences
    if (!isMandatory) {
      if (sel.category === 'platform_updates' && !c.allowProductUpdates) return false;
      if (sel.category === 'general' && !c.allowMarketing) return false;
    }

    if (sel.audienceType === 'active') return c.subscriptionStatus === 'active';
    if (sel.audienceType === 'expired') return ['expired', 'grace_period'].includes(c.subscriptionStatus);
    if (sel.audienceType === 'expiring_soon') {
      if (c.subscriptionStatus === 'expiring_soon') return true;
      if (!c.subscriptionExpiryDate) return false;
      const days = Math.ceil((new Date(c.subscriptionExpiryDate).getTime() - Date.now()) / 86_400_000);
      return days >= 0 && days <= 30;
    }
    if (sel.audienceType === 'plan') {
      return !sel.planCode || c.subscriptionPlanCode === sel.planCode;
    }
    if (sel.audienceType === 'selected') {
      return Array.isArray(sel.businessIds) && sel.businessIds.includes(c.businessId);
    }
    return true;
  });
  });
}

function buildFromHeader(settings: PlatformEmailSettings): string {
  const configured = settings.senderEmail?.trim();
  if (configured) {
    // If Resend is active without SMTP override and the saved email still uses unverified @hospitalityos.ng,
    // use the active verified default sender (HOSPITALITY OS <no-reply@send.gnvworldwide.com>).
    const providerStatus = getEmailProviderConfigStatus();
    if (
      providerStatus.activeProvider === 'resend' &&
      configured.toLowerCase().includes('@hospitalityos.ng') &&
      process.env.RESEND_HOSPITALITYOS_VERIFIED !== 'true'
    ) {
      return getDefaultFromAddress();
    }
    return `${settings.senderName} <${configured}>`;
  }
  return getDefaultFromAddress();
}

function computeCampaignDeliveryTotalsFromDb(
  rows: Array<{ status: string }>
) {
  const queued = rows.filter((r) => r.status === 'queued').length;
  const accepted = rows.filter((r) => r.status === 'accepted').length;
  const delivered = rows.filter((r) => r.status === 'delivered').length;
  const failed = rows.filter((r) => r.status === 'failed').length;
  const bounced = rows.filter((r) => r.status === 'bounced' || r.status === 'suppressed').length;
  return { queued, accepted, delivered, failed, bounced, total: rows.length };
}

export async function refreshCampaignCounters(db: DbClient, campaignId: string): Promise<void> {
  return runEmailCentrePlatformTx(db, 'gnv_email_counters', async (exec) => {
  const rows = (await exec
    .prepare(`SELECT status FROM email_delivery_logs WHERE campaign_id = ?`)
    .all(campaignId)) as Array<{ status: string }>;
  const c = computeCampaignDeliveryTotalsFromDb(rows);

  const camp = (await exec
    .prepare(`SELECT status FROM email_campaigns WHERE id = ?`)
    .get(campaignId)) as { status: string } | undefined;
  if (!camp || camp.status === 'cancelled' || camp.status === 'draft') return;

  let nextStatus = camp.status;
  if (c.queued === 0 && c.total > 0) {
    const goodCount = c.accepted + c.delivered;
    if (goodCount === 0 && (c.failed > 0 || c.bounced > 0)) {
      nextStatus = 'failed';
    } else if (c.failed > 0 || c.bounced > 0) {
      nextStatus = 'partially_delivered';
    } else {
      nextStatus = 'sent';
    }
  }

  const now = nowIso();
  await exec
    .prepare(
      `UPDATE email_campaigns
       SET status = ?, total_recipients = ?, queued_count = ?, accepted_count = ?, delivered_count = ?, failed_count = ?, bounced_count = ?,
           completed_at = COALESCE(completed_at, ?), updated_at = ?
       WHERE id = ?`
    )
    .run(nextStatus, c.total, c.queued, c.accepted, c.delivered, c.failed, c.bounced, now, now, campaignId);
  });
}

export async function sendSingleLoggedEmail(
  db: DbClient,
  params: {
    logId: string;
    to: string;
    subject: string;
    html: string;
    text: string;
    replyTo?: string;
    from?: string;
    unsubscribeUrl?: string;
    isMandatory?: boolean;
    attachments?: EmailAttachmentInput[];
  }
): Promise<{ status: 'accepted' | 'failed'; messageId?: string; error?: string }> {
  if (db.dialect === 'postgres' && db.rlsContext && !['tenant', 'platform'].includes(db.rlsContext)) {
    throw new DomainError('Tenant or platform transaction context required for email delivery logs.', 403, 'EMAIL_CONTEXT_REQUIRED');
  }
  const now = nowIso();
  const headers: Record<string, string> = {};
  if (!params.isMandatory && params.unsubscribeUrl) {
    headers['List-Unsubscribe'] = `<${params.unsubscribeUrl}>`;
  }

  const sendRes = await sendTransactionalEmail({
    to: params.to,
    subject: params.subject,
    html: params.html,
    text: params.text,
    from: params.from,
    replyTo: params.replyTo,
    headers,
    attachments: params.attachments,
    // Batch campaign items maintain persistent DB retry_count/next_retry_at state
    retries: 0,
  });

  if (sendRes.delivered && sendRes.deliveryState === 'accepted') {
    await withPlatformReadOrWrite(db, 'gnv_email_delivery_log', (exec) =>
      exec
        .prepare(
          `UPDATE email_delivery_logs
           SET status = 'accepted', provider = ?, provider_message_id = ?, failure_reason = '',
               accepted_at = ?, next_retry_at = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(sendRes.channel, sendRes.messageId || '', now, now, params.logId)
    );
    return { status: 'accepted', messageId: sendRes.messageId };
  }

  // Schedule automatic retry with exponential backoff if retries remain
  await withPlatformReadOrWrite(db, 'gnv_email_delivery_log', async (exec) => {
    const logRow = (await exec
      .prepare(`SELECT retry_count, max_retries FROM email_delivery_logs WHERE id = ?`)
      .get(params.logId)) as { retry_count: number; max_retries: number } | undefined;

    const retries = Number(logRow?.retry_count ?? 0);
    const maxRetries = Number(logRow?.max_retries ?? 3);
    const backoffMs = 5 * 60_000 * Math.pow(2, Math.min(retries, 6));
    const nextRetry =
      retries < maxRetries
        ? new Date(Date.now() + backoffMs).toISOString()
        : null;

    await exec
      .prepare(
        `UPDATE email_delivery_logs
         SET status = 'failed', provider = ?, failure_reason = ?, failed_at = ?, next_retry_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        sendRes.channel,
        sendRes.error || 'Provider delivery failed or unconfigured',
        now,
        nextRetry,
        now,
        params.logId
      );
  });

  return { status: 'failed', error: sendRes.error };
}

export async function createOrUpdateCampaign(
  db: DbClient,
  input: {
    id?: string;
    title: string;
    category: EmailCategory;
    audienceType: AudienceSelection['audienceType'];
    audienceFilter?: { planCode?: string; businessIds?: string[]; onlyPrimary?: boolean };
    subject: string;
    heading?: string;
    bodyHtml: string;
    imageUrl?: string;
    ctaLabel?: string;
    ctaUrl?: string;
    attachments?: EmailAttachmentInput[];
    maintenanceMeta?: { date?: string; time?: string; duration?: string; affectedServices?: string };
    scheduledFor?: string | null;
    actorUserId: string;
    actorName: string;
  }
) {
  if (!input.subject.trim() || !input.bodyHtml.trim()) {
    throw new DomainError('Email subject and body content are required.', 400);
  }
  const safeAttachments = sanitizeEmailAttachments(input.attachments);
  const now = nowIso();
  const status = input.scheduledFor ? 'scheduled' : 'draft';

  return runEmailCentrePlatformTx(db, input.actorUserId, async (exec) => {
  if (input.id) {
    await exec
      .prepare(
        `UPDATE email_campaigns
         SET title = ?, category = ?, audience_type = ?, audience_filter_json = ?,
             subject = ?, heading = ?, body_html = ?, image_url = ?, cta_label = ?, cta_url = ?,
             attachments_json = ?, maintenance_meta_json = ?, status = ?, scheduled_for = ?, updated_at = ?
         WHERE id = ? AND status IN ('draft', 'scheduled')`
      )
      .run(
        input.title.trim() || input.subject.trim(),
        input.category,
        input.audienceType,
        JSON.stringify(input.audienceFilter || {}),
        input.subject.trim(),
        (input.heading || input.subject).trim(),
        input.bodyHtml,
        input.imageUrl || '',
        input.ctaLabel || '',
        input.ctaUrl || '',
        JSON.stringify(safeAttachments),
        JSON.stringify(input.maintenanceMeta || {}),
        status,
        input.scheduledFor || null,
        now,
        input.id
      );
    return (await exec.prepare(`SELECT * FROM email_campaigns WHERE id = ?`).get(input.id)) as Record<string, unknown>;
  }

  const id = newId('ecmp');
  const ref = `CMP-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  await exec
    .prepare(
      `INSERT INTO email_campaigns
       (id, campaign_ref, title, category, audience_type, audience_filter_json, subject, heading, body_html, image_url,
        cta_label, cta_url, attachments_json, maintenance_meta_json, status, scheduled_for, created_by_user_id, created_by_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      ref,
      input.title.trim() || input.subject.trim(),
      input.category,
      input.audienceType,
      JSON.stringify(input.audienceFilter || {}),
      input.subject.trim(),
      (input.heading || input.subject).trim(),
      input.bodyHtml,
      input.imageUrl || '',
      input.ctaLabel || '',
      input.ctaUrl || '',
      JSON.stringify(safeAttachments),
      JSON.stringify(input.maintenanceMeta || {}),
      status,
      input.scheduledFor || null,
      input.actorUserId,
      input.actorName,
      now,
      now
    );

  await recordAuditLog(exec, {
    businessId: null,
    actorUserId: input.actorUserId,
    actorName: input.actorName,
    action: status === 'scheduled' ? 'email_campaign_scheduled' : 'email_campaign_draft_saved',
    entityType: 'email_campaign',
    entityId: id,
    newValue: { ref, category: input.category, audienceType: input.audienceType, scheduledFor: input.scheduledFor || null },
  });

  return (await exec.prepare(`SELECT * FROM email_campaigns WHERE id = ?`).get(id)) as Record<string, unknown>;
  });
}

export async function previewCampaignEmail(
  db: DbClient,
  input: {
    category: EmailCategory;
    subject: string;
    heading?: string;
    bodyHtml: string;
    imageUrl?: string;
    ctaLabel?: string;
    ctaUrl?: string;
    maintenanceMeta?: { date?: string; time?: string; duration?: string; affectedServices?: string };
    sampleBusinessId?: string;
  }
) {
  return runEmailCentrePlatformTx(db, 'gnv_email_preview', async (exec) => {
  const settings = await getPlatformEmailSettings(exec);
  const directory = await listBusinessEmailDirectory(exec);
  const sample =
    (input.sampleBusinessId ? directory.find((d) => d.businessId === input.sampleBusinessId) : directory[0]) || {
      businessName: 'Aurelia Grand Hotel & Suites',
      email: 'ceo@aurelia.demo',
      subscriptionPlanName: 'Enterprise',
      subscriptionStatus: 'active',
      subscriptionExpiryDate: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    };

  const base = getAppBaseUrl();
  const expStr = sample.subscriptionExpiryDate ? sample.subscriptionExpiryDate.slice(0, 10) : 'N/A';
  const daysLeft = sample.subscriptionExpiryDate
    ? Math.max(0, Math.ceil((new Date(sample.subscriptionExpiryDate).getTime() - Date.now()) / 86_400_000))
    : 30;

  return renderBrandedPlatformEmail({
    category: input.category,
    subject: input.subject,
    heading: input.heading,
    bodyHtml: input.bodyHtml,
    imageUrl: input.imageUrl,
    ctaLabel: input.ctaLabel,
    ctaUrl: input.ctaUrl ? (input.ctaUrl.startsWith('/') && base ? `${base}${input.ctaUrl}` : input.ctaUrl) : undefined,
    maintenanceMeta: input.maintenanceMeta,
    tokens: {
      business_name: sample.businessName,
      business_email: sample.email,
      plan_name: sample.subscriptionPlanName,
      subscription_status: sample.subscriptionStatus,
      expiry_date: expStr,
      days_remaining: daysLeft,
      renewal_url: `${base}/manager?tab=subscription`,
      support_email: settings.supportEmail,
      maintenance_date: input.maintenanceMeta?.date,
      maintenance_time: input.maintenanceMeta?.time,
      maintenance_duration: input.maintenanceMeta?.duration,
      affected_services: input.maintenanceMeta?.affectedServices,
    },
    footerText: settings.footerText,
    supportEmail: settings.supportEmail,
    unsubscribeUrl: `${base}/api/public/email-preferences?token=preview-token`,
  });
  });
}

export async function sendCampaignTestEmail(
  db: DbClient,
  input: {
    toEmail: string;
    category: EmailCategory;
    subject: string;
    heading?: string;
    bodyHtml: string;
    imageUrl?: string;
    ctaLabel?: string;
    ctaUrl?: string;
    attachments?: EmailAttachmentInput[];
    maintenanceMeta?: { date?: string; time?: string; duration?: string; affectedServices?: string };
    actorUserId: string;
    actorName: string;
  }
) {
  return runEmailCentrePlatformTx(db, input.actorUserId, async (exec) => {
  const settings = await getPlatformEmailSettings(exec);
  const safeAttachments = sanitizeEmailAttachments(input.attachments);
  const rendered = await previewCampaignEmail(exec, input);
  const testSubject = `[TEST] ${rendered.subject}`;
  const logId = newId('elg');
  const now = nowIso();

  await exec
    .prepare(
      `INSERT INTO email_delivery_logs
       (id, campaign_id, business_id, contact_id, idempotency_key, category, recipient_email, recipient_name,
        subject, body_html, status, sent_by_user_id, sent_by_name, created_at, updated_at)
       VALUES (?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`
    )
    .run(
      logId,
      `test-${logId}`,
      input.category,
      input.toEmail.trim().toLowerCase(),
      input.actorName,
      testSubject,
      rendered.html,
      input.actorUserId,
      input.actorName,
      now,
      now
    );

  const res = await sendSingleLoggedEmail(exec, {
    logId,
    to: input.toEmail.trim().toLowerCase(),
    subject: testSubject,
    html: rendered.html,
    text: rendered.text,
    from: buildFromHeader(settings),
    replyTo: settings.replyToEmail,
    isMandatory: true,
    attachments: safeAttachments,
  });

  return { logId, ...res };
  });
}

/**
 * Executes an email campaign in controlled rate-limited batches.
 * Sends individual personalized emails per recipient (recipients never see each other).
 */
export async function executeEmailCampaign(
  db: DbClient,
  campaignId: string,
  actor: { userId: string; fullName: string }
) {
  const duePrep = await runEmailCentrePlatformTx(db, actor.userId, async (exec) => {
    const cRow = (await exec
      .prepare(`SELECT * FROM email_campaigns WHERE id = ?`)
      .get(campaignId)) as Record<string, unknown> | undefined;

    if (!cRow) throw new Error('Campaign not found.');
    if (cRow.status === 'cancelled') throw new Error('Cancelled campaigns cannot be executed.');

    const platSettings = await getPlatformEmailSettings(exec);
    const fObj = safeJsonParse<{ planCode?: string; businessIds?: string[]; onlyPrimary?: boolean }>(
      cRow.audience_filter_json,
      {}
    );
    const mMeta = safeJsonParse<{ date?: string; time?: string; duration?: string; affectedServices?: string }>(
      cRow.maintenance_meta_json,
      {}
    );
    const atts = safeJsonParse<EmailAttachmentInput[]>(cRow.attachments_json, []);
    const cat = String(cRow.category) as EmailCategory;
    const mandatoryFlag = EMAIL_CATEGORY_META[cat]?.isMandatory ?? true;

    const recList = await resolveCampaignAudienceContacts(exec, {
      audienceType: String(cRow.audience_type) as AudienceSelection['audienceType'],
      planCode: fObj.planCode,
      businessIds: fObj.businessIds,
      category: cat,
      onlyPrimary: fObj.onlyPrimary,
    });

    const n = nowIso();
    await exec
      .prepare(
        `UPDATE email_campaigns SET status = 'processing', started_at = COALESCE(started_at, ?), total_recipients = ?, updated_at = ? WHERE id = ?`
      )
      .run(n, recList.length, n, campaignId);

    const b = getAppBaseUrl();
    const qList: Array<{
      logId: string;
      email: string;
      subject: string;
      html: string;
      text: string;
      unsubscribeUrl: string;
    }> = [];

    for (const r of recList) {
      const idempKey = `cmp-${campaignId}-${r.contactId}`;
      const already = await exec
        .prepare(`SELECT id FROM email_delivery_logs WHERE idempotency_key = ?`)
        .get(idempKey);
      if (already) continue;

      const contactRow = (await exec
        .prepare(`SELECT unsubscribe_token FROM business_email_contacts WHERE id = ?`)
        .get(r.contactId)) as { unsubscribe_token: string } | undefined;

      const expStr = r.subscriptionExpiryDate ? r.subscriptionExpiryDate.slice(0, 10) : 'N/A';
      const daysLeft = r.subscriptionExpiryDate
        ? Math.max(0, Math.ceil((new Date(r.subscriptionExpiryDate).getTime() - Date.now()) / 86_400_000))
        : 0;
      const unsubUrl = contactRow?.unsubscribe_token
        ? `${b}/api/public/email-preferences?token=${encodeURIComponent(contactRow.unsubscribe_token)}`
        : undefined;

      const rawCta = String(cRow.cta_url || '');
      const ctaUrl = rawCta.startsWith('/') && b ? `${b}${rawCta}` : rawCta;

      const rendered = renderBrandedPlatformEmail({
        category: cat,
        subject: String(cRow.subject),
        heading: String(cRow.heading || cRow.subject),
        bodyHtml: String(cRow.body_html),
        imageUrl: String(cRow.image_url || ''),
        ctaLabel: String(cRow.cta_label || ''),
        ctaUrl,
        maintenanceMeta: mMeta,
        tokens: {
          business_name: r.businessName,
          business_email: r.email,
          plan_name: r.subscriptionPlanName,
          subscription_status: r.subscriptionStatus,
          expiry_date: expStr,
          days_remaining: daysLeft,
          renewal_url: `${b}/manager?tab=subscription`,
          support_email: platSettings.supportEmail,
          maintenance_date: mMeta.date,
          maintenance_time: mMeta.time,
          maintenance_duration: mMeta.duration,
          affected_services: mMeta.affectedServices,
        },
        footerText: platSettings.footerText,
        supportEmail: platSettings.supportEmail,
        unsubscribeUrl: unsubUrl,
      });

      const logId = newId('elg');
      await exec
        .prepare(
          `INSERT INTO email_delivery_logs
           (id, campaign_id, business_id, contact_id, idempotency_key, category, recipient_email, recipient_name,
            subject, body_html, status, sent_by_user_id, sent_by_name, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`
        )
        .run(
          logId,
          campaignId,
          r.businessId,
          r.contactId,
          idempKey,
          cat,
          r.email,
          r.businessName,
          rendered.subject,
          rendered.html,
          actor.userId,
          actor.fullName,
          n,
          n
        );

      qList.push({
        logId,
        email: r.email,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        unsubscribeUrl: unsubUrl || '',
      });
    }

    return {
      settings: platSettings,
      attachments: atts,
      isMandatory: mandatoryFlag,
      fromHeader: buildFromHeader(platSettings),
      queuedRecords: qList,
    };
  });

  const { settings, attachments, isMandatory, fromHeader, queuedRecords } = duePrep;

  // Process in controlled rate-limited batches OUTSIDE database locks
  for (let i = 0; i < queuedRecords.length; i += settings.batchSize) {
    const chunk = queuedRecords.slice(i, i + settings.batchSize);
    for (const item of chunk) {
      await sendSingleLoggedEmail(db, {
        logId: item.logId,
        to: item.email,
        subject: item.subject,
        html: item.html,
        text: item.text,
        from: fromHeader,
        replyTo: settings.replyToEmail,
        unsubscribeUrl: item.unsubscribeUrl,
        isMandatory,
        attachments,
      });
      if (settings.rateLimitDelayMs > 0) {
        await new Promise((res) => setTimeout(res, Math.min(250, settings.rateLimitDelayMs)));
      }
    }
  }

  return runEmailCentrePlatformTx(db, actor.userId, async (exec) => {
    await refreshCampaignCounters(exec, campaignId);
    await recordAuditLog(exec, {
      businessId: null,
      actorUserId: actor.userId,
      actorName: actor.fullName,
      action: 'email_campaign_executed',
      entityType: 'email_campaign',
      entityId: campaignId,
      newValue: { recipientsProcessed: queuedRecords.length },
    });
    return (await exec.prepare(`SELECT * FROM email_campaigns WHERE id = ?`).get(campaignId)) as Record<string, unknown>;
  });
}

export async function cancelScheduledCampaign(
  db: DbClient,
  campaignId: string,
  actor: { userId: string; fullName: string }
) {
  return runEmailCentrePlatformTx(db, actor.userId, async (exec) => {
  const existing = (await exec
    .prepare(`SELECT id, status, campaign_ref FROM email_campaigns WHERE id = ?`)
    .get(campaignId)) as { id: string; status: string; campaign_ref: string } | undefined;
  if (!existing) throw new Error('Campaign not found');
  if (!['draft', 'scheduled'].includes(existing.status)) {
    throw new Error(`Cannot cancel a campaign with status "${existing.status}"`);
  }

  const now = nowIso();
  await exec
    .prepare(`UPDATE email_campaigns SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?`)
    .run(now, now, campaignId);

  await recordAuditLog(exec, {
    businessId: null,
    actorUserId: actor.userId,
    actorName: actor.fullName,
    action: 'email_campaign_cancelled',
    entityType: 'email_campaign',
    entityId: campaignId,
    newValue: { campaignRef: existing.campaign_ref },
  });

  return { ok: true, status: 'cancelled' };
  });
}

export async function duplicateCampaign(
  db: DbClient,
  campaignId: string,
  actor: { userId: string; fullName: string }
) {
  return runEmailCentrePlatformTx(db, actor.userId, async (exec) => {
  const orig = (await exec.prepare(`SELECT * FROM email_campaigns WHERE id = ?`).get(campaignId)) as
    | Record<string, unknown>
    | undefined;
  if (!orig) throw new Error('Source campaign not found');

  return createOrUpdateCampaign(exec, {
    title: `${String(orig.title)} (Copy)`,
    category: String(orig.category) as EmailCategory,
    audienceType: String(orig.audience_type) as AudienceSelection['audienceType'],
    audienceFilter: safeJsonParse(orig.audience_filter_json, {}),
    subject: String(orig.subject),
    heading: String(orig.heading),
    bodyHtml: String(orig.body_html),
    imageUrl: String(orig.image_url || ''),
    ctaLabel: String(orig.cta_label || ''),
    ctaUrl: String(orig.cta_url || ''),
    attachments: safeJsonParse(orig.attachments_json, []),
    maintenanceMeta: safeJsonParse(orig.maintenance_meta_json, {}),
    actorUserId: actor.userId,
    actorName: actor.fullName,
  });
  });
}

export async function retryFailedEmailLogs(
  db: DbClient,
  filter: { campaignId?: string; logId?: string },
  actor: { userId: string; fullName: string }
) {
  const { settings, rows } = await runEmailCentrePlatformTx(db, actor.userId, async (exec) => {
    const s = await getPlatformEmailSettings(exec);
    const clauses = ["status = 'failed'", 'retry_count < max_retries'];
    const args: unknown[] = [];

    if (filter.logId) {
      clauses.push('id = ?');
      args.push(filter.logId);
    }
    if (filter.campaignId) {
      clauses.push('campaign_id = ?');
      args.push(filter.campaignId);
    }

    const r = (await exec
      .prepare(`SELECT * FROM email_delivery_logs WHERE ${clauses.join(' AND ')} LIMIT 50`)
      .all(...args)) as Array<Record<string, unknown>>;
    return { settings: s, rows: r };
  });

  let retried = 0;
  let accepted = 0;
  const affectedCampaigns = new Set<string>();

  for (const row of rows) {
    const id = String(row.id);
    const now = nowIso();
    await runEmailCentrePlatformTx(db, actor.userId, (exec) =>
      exec
        .prepare(`UPDATE email_delivery_logs SET retry_count = retry_count + 1, updated_at = ? WHERE id = ?`)
        .run(now, id)
    );

    const cat = String(row.category || 'general') as EmailCategory;
    const html = String(row.body_html || `<p>${String(row.subject)}</p>`);
    const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const res = await sendSingleLoggedEmail(db, {
      logId: id,
      to: String(row.recipient_email),
      subject: String(row.subject),
      html,
      text,
      from: buildFromHeader(settings),
      replyTo: settings.replyToEmail,
      isMandatory: EMAIL_CATEGORY_META[cat]?.isMandatory ?? true,
    });
    retried += 1;
    if (res.status === 'accepted') accepted += 1;
    if (row.campaign_id) affectedCampaigns.add(String(row.campaign_id));
  }

  if (affectedCampaigns.size > 0 || retried > 0) {
    await runEmailCentrePlatformTx(db, actor.userId, async (exec) => {
      for (const cid of affectedCampaigns) {
        await refreshCampaignCounters(exec, cid);
      }

      if (retried > 0) {
        await recordAuditLog(exec, {
          businessId: null,
          actorUserId: actor.userId,
          actorName: actor.fullName,
          action: 'email_failed_retries_executed',
          entityType: 'email_delivery_log',
          entityId: filter.logId || filter.campaignId || 'batch',
          newValue: { retried, accepted },
        });
      }
    });
  }

  return { retried, accepted };
}

/**
 * Dispatches & logs a branded subscription expiry / renewal reminder email via Central Email Centre,
 * guaranteeing idempotency across subscription term + interval key.
 */
export async function sendSubscriptionReminderEmail(
  db: DbClient,
  params: {
    businessId: string;
    businessName: string;
    subscriptionId: string;
    planName: string;
    expiryDateIso: string;
    daysRemaining: number;
    intervalKey: string; // e.g., '30d', '14d', '7d', '3d', '1d', '0d', 'post_expiry'
    subject: string;
    heading: string;
    bodyHtml: string;
  }
): Promise<{ skippedDuplicate: boolean; logId?: string; status?: string }> {
  await syncBusinessEmailDirectory(db, params.businessId);
  const settings = await getPlatformEmailSettings(db);
  const base = getAppBaseUrl();
  const expiryCycle = (params.expiryDateIso || 'none').slice(0, 10);
  const idempKey = `sub-${params.subscriptionId}-${expiryCycle}-${params.intervalKey}`;

  const logId = newId('elg');
  const now = nowIso();

  const prepared = await withTenantTransaction(params.businessId, async (tx) => {
    const existing = await tx
      .prepare(`SELECT id, status FROM email_delivery_logs WHERE idempotency_key = ?`)
      .get(idempKey);
    if (existing) {
      return { skippedDuplicate: true as const };
    }

    const contacts = (await tx
      .prepare(
        `SELECT id, email, suppressed, suppression_reason
         FROM business_email_contacts
         WHERE business_id = ? AND allow_essential_notices = 1 AND is_primary = 1
         LIMIT 1`
      )
      .all(params.businessId)) as Array<{ id: string; email: string; suppressed: number; suppression_reason: string }>;

    const contact = contacts[0];
    if (!contact || (contact.suppressed === 1 && contact.suppression_reason === 'hard_bounce')) {
      return { skippedNoContact: true as const };
    }

    const rendered = renderBrandedPlatformEmail({
      category: 'subscription',
      subject: params.subject,
      heading: params.heading,
      bodyHtml: params.bodyHtml,
      ctaLabel: 'Renew Subscription Now',
      ctaUrl: `${base}/manager?tab=subscription`,
      tokens: {
        business_name: params.businessName,
        business_email: contact.email,
        plan_name: params.planName,
        expiry_date: expiryCycle,
        days_remaining: Math.max(0, params.daysRemaining),
        renewal_url: `${base}/manager?tab=subscription`,
        support_email: settings.supportEmail,
      },
      footerText: settings.footerText,
      supportEmail: settings.supportEmail,
    });

    try {
      await tx
        .prepare(
          `INSERT INTO email_delivery_logs
           (id, campaign_id, business_id, contact_id, subscription_id, reminder_interval_key, idempotency_key,
            category, recipient_email, recipient_name, subject, body_html, status, sent_by_name, created_at, updated_at)
           VALUES (?, NULL, ?, ?, ?, ?, ?, 'subscription', ?, ?, ?, ?, 'queued', 'GNV Subscription Scheduler', ?, ?)`
        )
        .run(
          logId,
          params.businessId,
          contact.id,
          params.subscriptionId,
          params.intervalKey,
          idempKey,
          contact.email,
          params.businessName,
          rendered.subject,
          rendered.html,
          now,
          now
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
      if (msg.includes('unique') || msg.includes('constraint') || msg.includes('duplicate')) {
        return { skippedDuplicate: true as const };
      }
      throw err;
    }

    return { skippedDuplicate: false as const, contact, rendered };
  });

  if ('skippedDuplicate' in prepared && prepared.skippedDuplicate) {
    return { skippedDuplicate: true };
  }
  if ('skippedNoContact' in prepared && prepared.skippedNoContact) {
    return { skippedDuplicate: false };
  }
  const { contact, rendered } = prepared;

  const sendRes = await sendSingleLoggedEmail(db, {
    logId,
    to: contact.email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    from: buildFromHeader(settings),
    replyTo: settings.replyToEmail,
    isMandatory: true,
  });

  return { skippedDuplicate: false, logId, status: sendRes.status };
}

export async function processEmailWebhookEvent(
  db: DbClient,
  input: {
    provider: string;
    eventType: string;
    externalEventId?: string;
    providerMessageId?: string;
    recipientEmail?: string;
    reason?: string;
    payload: unknown;
  }
) {
  const run = async (tx: DbClient) => {
    const cleanExternalId = input.externalEventId?.trim() || '';
    const evtId = cleanExternalId
      ? `ewh_svix_${crypto.createHash('sha256').update(`${input.provider}:${cleanExternalId}`).digest('hex').slice(0, 24)}`
      : newId('ewh');

    if (cleanExternalId) {
      const existingBySvix = (await tx
        .prepare(`SELECT id FROM email_webhook_events WHERE id = ? LIMIT 1`)
        .get(evtId)) as { id: string } | undefined;
      if (existingBySvix) {
        return { evtId: existingBySvix.id, updated: 0, skippedDuplicate: true };
      }
    }

    if (input.providerMessageId) {
      const existingEvt = (await tx
        .prepare(
          `SELECT id FROM email_webhook_events WHERE provider = ? AND event_type = ? AND provider_message_id = ? LIMIT 1`
        )
        .get(input.provider, input.eventType, input.providerMessageId)) as { id: string } | undefined;
      if (existingEvt) {
        return { evtId: existingEvt.id, updated: 0, skippedDuplicate: true };
      }
    }

    const now = nowIso();
    const insertRes = await tx
      .prepare(
        `INSERT INTO email_webhook_events (id, provider, event_type, provider_message_id, recipient_email, payload_json, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`
      )
      .run(
        evtId,
        input.provider,
        input.eventType,
        input.providerMessageId || '',
        (input.recipientEmail || '').toLowerCase(),
        JSON.stringify(input.payload || {}),
        now
      );

    if (insertRes.changes === 0) {
      return { evtId, updated: 0, skippedDuplicate: true };
    }

    if (!input.providerMessageId) {
      return { evtId, updated: 0 };
    }

    const log = (await tx
      .prepare(`SELECT id, campaign_id, contact_id, category, recipient_email FROM email_delivery_logs WHERE provider_message_id = ?`)
      .get(input.providerMessageId)) as
      | { id: string; campaign_id: string | null; contact_id: string | null; category: string; recipient_email: string }
      | undefined;

    if (!log) {
      return { evtId, updated: 0 };
    }

    const evt = input.eventType.toLowerCase();
    if (evt.includes('delivered')) {
      await tx
        .prepare(`UPDATE email_delivery_logs SET status = 'delivered', delivered_at = ?, updated_at = ? WHERE id = ?`)
        .run(now, now, log.id);
      if (log.contact_id) {
        await tx
          .prepare(`UPDATE business_email_contacts SET last_delivered_at = ?, updated_at = ? WHERE id = ?`)
          .run(now, now, log.contact_id);
      }
    } else if (evt.includes('bounce')) {
      await tx
        .prepare(
          `UPDATE email_delivery_logs SET status = 'bounced', bounced_at = ?, failure_reason = ?, updated_at = ? WHERE id = ?`
        )
        .run(now, input.reason || 'Recipient mailbox bounced', now, log.id);
      if (log.contact_id) {
        await tx
          .prepare(
            `UPDATE business_email_contacts SET suppressed = 1, suppression_reason = 'hard_bounce', updated_at = ? WHERE id = ?`
          )
          .run(now, log.contact_id);
      }
    } else if (evt.includes('complain') || evt.includes('spam')) {
      await tx
        .prepare(
          `UPDATE email_delivery_logs SET status = 'suppressed', failure_reason = ?, updated_at = ? WHERE id = ?`
        )
        .run(input.reason || 'Spam complaint received', now, log.id);
      if (log.contact_id) {
        await tx
          .prepare(
            `UPDATE business_email_contacts SET allow_product_updates = 0, allow_marketing = 0, suppressed = 1, suppression_reason = 'complaint', updated_at = ? WHERE id = ?`
          )
          .run(now, log.contact_id);
      }
    } else if (evt.includes('fail') || evt.includes('delay')) {
      await tx
        .prepare(
          `UPDATE email_delivery_logs SET status = 'failed', failed_at = ?, failure_reason = ?, updated_at = ?
           WHERE id = ? AND status NOT IN ('delivered', 'bounced', 'suppressed')`
        )
        .run(now, input.reason || `Provider reported ${input.eventType}`, now, log.id);
    }

    if (log.campaign_id) {
      await refreshCampaignCounters(tx, log.campaign_id);
    }

    return { evtId, updated: 1, logId: log.id };
  };
  if (db.dialect !== 'postgres') {
    return withTransaction(run);
  }
  return runEmailCentrePlatformTx(db, 'gnv_email_webhook', run);
}

/**
 * Autonomous backend scheduler tick:
 * 1. Executes due scheduled email campaigns.
 * 2. Retries eligible failed deliveries whose next_retry_at has arrived.
 */
export async function runEmailCentreSweep(db: DbClient, referenceDate: Date = new Date()) {
  await ensureDefaultEmailTemplates(db);
  await syncBusinessEmailDirectory(db);
  const nowStr = referenceDate.toISOString();

  const { dueCampaigns, dueRetries } = await runEmailCentrePlatformTx(db, 'gnv_email_cron', async (exec) => {
    const campaigns = (await exec
      .prepare(
        `SELECT id, created_by_user_id, created_by_name
         FROM email_campaigns
         WHERE status = 'scheduled' AND scheduled_for IS NOT NULL AND scheduled_for <= ?`
      )
      .all(nowStr)) as Array<{ id: string; created_by_user_id: string | null; created_by_name: string | null }>;

    const retries = (await exec
      .prepare(
        `SELECT id FROM email_delivery_logs
         WHERE status = 'failed' AND retry_count < max_retries AND next_retry_at IS NOT NULL AND next_retry_at <= ?
         LIMIT 25`
      )
      .all(nowStr)) as Array<{ id: string }>;

    return { dueCampaigns: campaigns, dueRetries: retries };
  });

  let campaignsTriggered = 0;
  let failed = 0;
  for (const camp of dueCampaigns) {
    try {
      await executeEmailCampaign(db, camp.id, {
        userId: camp.created_by_user_id || 'usr_gnv_superadmin',
        fullName: camp.created_by_name || 'GNV Scheduled Broadcaster',
      });
      campaignsTriggered += 1;
    } catch {
      failed += 1;
    }
  }

  let retriedCount = 0;
  for (const r of dueRetries) {
    try {
      const res = await retryFailedEmailLogs(
        db,
        { logId: r.id },
        { userId: 'usr_gnv_superadmin', fullName: 'GNV Email Retry Scheduler' }
      );
      retriedCount += res.retried;
    } catch {
      failed += 1;
    }
  }

  return { campaignsTriggered, retriedCount, failed, provider: getEmailProviderConfigStatus() };
}
