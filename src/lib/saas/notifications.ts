import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import { createNotification } from '@/lib/domain/audit';
import { getPublicBrandBaseUrl } from '@/lib/brand/assets';
import { getBrandContactConfig } from '@/lib/config/brand-contact';
import { sendTransactionalEmail } from '@/lib/email/mailer';
import { renderBrandedPlatformEmail } from '@/lib/email/templates';
import { DomainError } from '@/lib/utils/format';

export type SubscriptionMilestone =
  | 'registration'
  | 'payment_pending'
  | 'payment_verified'
  | 'licence_issued'
  | 'reminder_30d'
  | 'reminder_14d'
  | 'reminder_7d'
  | 'reminder_3d'
  | 'reminder_1d'
  | 'reminder_0d'
  | 'grace_period'
  | 'expired'
  | 'post_expiry'
  | 'suspended'
  | 'reactivated'
  | 'renewal_success'
  | 'payment_failed'
  | 'trial_activated'
  | 'trial_3d'
  | 'trial_1d'
  | 'trial_expired'
  | 'trial_duplicate_flagged';

async function sendOptionalEmail(
  to: string,
  subject: string,
  body: string,
  businessName?: string,
  meta?: { businessId?: string; subscriptionId?: string | null; db?: DbClient }
): Promise<{ status: string; ref: string }> {
  if (!to) return { status: 'skipped_unconfigured', ref: '' };
  const brand = getBrandContactConfig();
  const rendered = renderBrandedPlatformEmail({
    category: 'subscription',
    subject,
    heading: subject,
    bodyHtml: `<p>${body.replace(/\n/g, '<br/>')}</p>`,
    ctaLabel: 'Open Subscription & Billing',
    ctaUrl: `${getPublicBrandBaseUrl() || (process.env.NODE_ENV === 'production' ? brand.websiteUrl : '')}/manager?tab=subscription`,
    tokens: { business_name: businessName || 'Hospitality Partner' },
    footerText: `${brand.parentCompany} • ${brand.brandName} • ${brand.websiteUrl} • ${brand.phone}`,
    supportEmail: brand.supportEmail,
  });
  const res = await sendTransactionalEmail({
    to,
    replyTo: brand.supportEmail,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    auditContext: meta?.db
      ? {
          db: meta.db,
          businessId: meta.businessId ?? null,
          subscriptionId: meta.subscriptionId ?? null,
          category: 'subscription',
          recipientName: businessName || '',
          actorName: 'Subscription Lifecycle',
        }
      : undefined,
  });
  if (res.delivered) {
    return { status: 'sent', ref: res.messageId || res.channel };
  }
  return {
    status: res.channel === 'dev_console' ? 'queued' : 'failed',
    ref: res.error || res.channel,
  };
}

async function sendOptionalWhatsApp(phone: string, body: string): Promise<{ status: string; ref: string }> {
  const apiUrl = process.env.WHATSAPP_API_URL?.trim();
  const token = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
  if (!apiUrl || !token || !phone) {
    return { status: 'skipped_unconfigured', ref: '' };
  }
  try {
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone.replace(/[^\d+]/g, ''),
        type: 'text',
        text: { body },
      }),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.ok ? 'sent' : 'failed', ref: `wa-${res.status}` };
  } catch {
    return { status: 'failed', ref: '' };
  }
}

export interface DeferredSubscriptionNotice {
  businessId: string;
  subscriptionId: string | null;
  milestone: SubscriptionMilestone;
  title: string;
  message: string;
  targetEmail: string;
  targetPhone: string;
  notifyPlatformAdmins?: boolean;
  adminTitle?: string;
  adminMessage?: string;
}

async function notifyPlatformAdminsOfSubscriptionEvent(
  db: DbClient,
  params: {
    milestone: SubscriptionMilestone;
    title: string;
    message: string;
    adminTitle?: string;
    adminMessage?: string;
  }
): Promise<number> {
  const runFanOut = async (adminExec: DbClient) => {
    const admins = (await adminExec
      .prepare(`SELECT id, platform_role FROM users WHERE portal_type = 'platform_admin' AND is_active = 1`)
      .all()) as Array<{ id: string; platform_role: string }>;

    let sentCount = 0;
    for (const adm of admins) {
      await createNotification(adminExec, {
        businessId: null,
        recipientUserId: adm.id,
        recipientRole: adm.platform_role || 'super_admin',
        category: `platform_${params.milestone}`,
        title: params.adminTitle || params.title,
        message: params.adminMessage || params.message,
        linkUrl: '/super-admin',
      });
      sentCount += 1;
    }
    return sentCount;
  };

  if (db.dialect === 'postgres' && db.rlsContext !== 'platform') {
    return withPlatformAdminTransaction('gnv_subscription_notice', runFanOut);
  }
  return runFanOut(db);
}

export async function persistDeferredSubscriptionNotificationLogs(
  tx: DbClient,
  notice: DeferredSubscriptionNotice,
  outcomes: {
    emailRes?: { status: string; ref: string } | null;
    waRes?: { status: string; ref: string } | null;
  }
): Promise<{ emailRecorded: boolean; whatsappRecorded: boolean }> {
  const businessId = String(notice.businessId || '').trim();
  if (!businessId) {
    throw new DomainError('Business context is required to persist subscription notifications.', 400, 'TENANT_REQUIRED');
  }

  const bizRow = (await tx.prepare(`SELECT id FROM businesses WHERE id = ? LIMIT 1`).get(businessId)) as
    | { id: string }
    | undefined;
  if (!bizRow) {
    throw new DomainError('Target business does not exist or is inaccessible in current tenant context.', 404, 'BUSINESS_NOT_FOUND');
  }

  if (notice.subscriptionId) {
    const subRow = (await tx
      .prepare(`SELECT id, business_id FROM subscriptions WHERE id = ? LIMIT 1`)
      .get(notice.subscriptionId)) as { id: string; business_id: string } | undefined;
    if (!subRow || String(subRow.business_id) !== businessId) {
      throw new DomainError('Subscription does not belong to target business.', 403, 'FORBIDDEN_TENANT_NOTIFICATION');
    }
  }

  const now = nowIso();
  let emailRecorded = false;
  let whatsappRecorded = false;

  if (notice.targetEmail && outcomes.emailRes) {
    await tx
      .prepare(
        `INSERT INTO subscription_notifications
         (id, business_id, subscription_id, milestone, channel, recipient, subject, body, delivery_status, external_ref, created_at)
         VALUES (?, ?, ?, ?, 'email', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('snt'),
        businessId,
        notice.subscriptionId,
        notice.milestone,
        notice.targetEmail,
        notice.title,
        notice.message,
        outcomes.emailRes.status,
        outcomes.emailRes.ref,
        now
      );
    emailRecorded = true;
  }

  if (notice.targetPhone && outcomes.waRes) {
    await tx
      .prepare(
        `INSERT INTO subscription_notifications
         (id, business_id, subscription_id, milestone, channel, recipient, subject, body, delivery_status, external_ref, created_at)
         VALUES (?, ?, ?, ?, 'whatsapp', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('snt'),
        businessId,
        notice.subscriptionId,
        notice.milestone,
        notice.targetPhone,
        notice.title,
        notice.message,
        outcomes.waRes.status,
        outcomes.waRes.ref,
        now
      );
    whatsappRecorded = true;
  }

  return { emailRecorded, whatsappRecorded };
}

export async function deliverDeferredSubscriptionNotice(
  db: DbClient,
  notice: DeferredSubscriptionNotice,
  options?: { throwOnError?: boolean }
): Promise<{ emailRecorded: boolean; whatsappRecorded: boolean; platformAdminsNotified: number }> {
  const businessId = String(notice.businessId || '').trim();
  if (!businessId) {
    if (options?.throwOnError) {
      throw new DomainError('Business context is required to deliver deferred notification.', 400, 'TENANT_REQUIRED');
    }
    return { emailRecorded: false, whatsappRecorded: false, platformAdminsNotified: 0 };
  }

  let emailRes: { status: string; ref: string } | null = null;
  let waRes: { status: string; ref: string } | null = null;
  let platformAdminsNotified = 0;
  let platformNotifyError: unknown = null;

  // Dispatch external email & WhatsApp outside DB locks; mailer logs inside its own tenant transaction when DB is omitted
  if (notice.targetEmail) {
    try {
      emailRes = await sendOptionalEmail(notice.targetEmail, notice.title, notice.message, undefined, {
        businessId,
        subscriptionId: notice.subscriptionId,
      });
    } catch (err) {
      console.error('[Deferred Subscription Email Send Error]', err);
      emailRes = { status: 'failed', ref: '' };
    }
  }
  if (notice.targetPhone) {
    try {
      waRes = await sendOptionalWhatsApp(notice.targetPhone, `${notice.title}: ${notice.message}`);
    } catch (err) {
      console.error('[Deferred Subscription WhatsApp Send Error]', err);
      waRes = { status: 'failed', ref: '' };
    }
  }

  // Fan out GNV platform admin alerts strictly inside a platform-admin transaction (never inside tenant tx)
  if (notice.notifyPlatformAdmins) {
    try {
      platformAdminsNotified = await notifyPlatformAdminsOfSubscriptionEvent(db, notice);
    } catch (err) {
      console.error('[Deferred Subscription Platform Admin Notification Error]', err);
      platformNotifyError = err;
    }
  }

  try {
    const persisted = await withTenantTransaction(businessId, (tx) =>
      persistDeferredSubscriptionNotificationLogs(tx, notice, { emailRes, waRes })
    );
    if (platformNotifyError && options?.throwOnError) {
      throw platformNotifyError;
    }
    return { ...persisted, platformAdminsNotified };
  } catch (err) {
    console.error('[Deferred Subscription Notification Persist Error]', err);
    if (options?.throwOnError) throw err;
    return { emailRecorded: false, whatsappRecorded: false, platformAdminsNotified };
  }
}

export async function dispatchSubscriptionNotification(
  db: DbClient,
  params: {
    businessId: string;
    subscriptionId?: string | null;
    milestone: SubscriptionMilestone;
    title: string;
    message: string;
    linkUrl?: string;
    notifyPlatformAdmins?: boolean;
    adminTitle?: string;
    adminMessage?: string;
    deferExternalDispatch?: boolean;
  }
): Promise<DeferredSubscriptionNotice | null> {
  const now = nowIso();

  // 1. Notify Business CEOs & Managers in-app
  const ceos = (await db
    .prepare(
      `SELECT u.id AS user_id, u.email, u.phone, e.role
       FROM employees e
       JOIN users u ON u.id = e.user_id
       WHERE e.business_id = ? AND e.status = 'active' AND (e.role = 'ceo' OR u.portal_type = 'ceo')`
    )
    .all(params.businessId)) as Array<{ user_id: string; email: string; phone: string; role: string }>;

  const bizProfile = (await db
    .prepare(`SELECT email, phone FROM business_profiles WHERE business_id = ?`)
    .get(params.businessId)) as { email: string; phone: string } | undefined;

  for (const ceo of ceos) {
    await createNotification(db, {
      businessId: params.businessId,
      recipientUserId: ceo.user_id,
      recipientRole: ceo.role,
      category: `subscription_${params.milestone}`,
      title: params.title,
      message: params.message,
      linkUrl: params.linkUrl || '/manager?tab=subscription',
    });
  }

  await db
    .prepare(
      `INSERT INTO subscription_notifications
       (id, business_id, subscription_id, milestone, channel, recipient, subject, body, delivery_status, created_at)
       VALUES (?, ?, ?, ?, 'in_app', ?, ?, ?, 'sent', ?)`
    )
    .run(
      newId('snt'),
      params.businessId,
      params.subscriptionId ?? null,
      params.milestone,
      ceos.map((c) => c.email).join(', ') || bizProfile?.email || 'business-owner',
      params.title,
      params.message,
      now
    );

  // 2. Email & WhatsApp dispatch hooks (deferred until after transaction commit when requested)
  const targetEmail = ceos[0]?.email || bizProfile?.email || '';
  const targetPhone = ceos[0]?.phone || bizProfile?.phone || '';

  if (params.deferExternalDispatch) {
    // 3. Return notice so GNV Platform Admin notifications + external sends execute strictly outside tenant tx
    return {
      businessId: params.businessId,
      subscriptionId: params.subscriptionId ?? null,
      milestone: params.milestone,
      title: params.title,
      message: params.message,
      targetEmail,
      targetPhone,
      notifyPlatformAdmins: Boolean(params.notifyPlatformAdmins),
      adminTitle: params.adminTitle,
      adminMessage: params.adminMessage,
    };
  }

  if (targetEmail) {
    const emailRes = await sendOptionalEmail(targetEmail, params.title, params.message);
    await db
      .prepare(
        `INSERT INTO subscription_notifications
         (id, business_id, subscription_id, milestone, channel, recipient, subject, body, delivery_status, external_ref, created_at)
         VALUES (?, ?, ?, ?, 'email', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('snt'),
        params.businessId,
        params.subscriptionId ?? null,
        params.milestone,
        targetEmail,
        params.title,
        params.message,
        emailRes.status,
        emailRes.ref,
        now
      );
  }

  if (targetPhone) {
    const waRes = await sendOptionalWhatsApp(targetPhone, `${params.title}: ${params.message}`);
    await db
      .prepare(
        `INSERT INTO subscription_notifications
         (id, business_id, subscription_id, milestone, channel, recipient, subject, body, delivery_status, external_ref, created_at)
         VALUES (?, ?, ?, ?, 'whatsapp', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('snt'),
        params.businessId,
        params.subscriptionId ?? null,
        params.milestone,
        targetPhone,
        params.title,
        params.message,
        waRes.status,
        waRes.ref,
        now
      );
  }

  // 3. Notify GNV Platform Admins strictly inside platform-admin transaction context
  if (params.notifyPlatformAdmins) {
    await notifyPlatformAdminsOfSubscriptionEvent(db, {
      milestone: params.milestone,
      title: params.title,
      message: params.message,
      adminTitle: params.adminTitle,
      adminMessage: params.adminMessage,
    });
  }
  return null;
}
