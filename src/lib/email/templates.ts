import { getEmailBrandLogoUrl } from '@/lib/brand/assets';
import { getBrandContactConfig, getPlatformCopyrightText } from '@/lib/config/brand-contact';

export type EmailCategory =
  | 'platform_updates'
  | 'maintenance'
  | 'announcements'
  | 'general'
  | 'subscription';

export const EMAIL_CATEGORY_META: Record<
  EmailCategory,
  { label: string; badgeBg: string; badgeColor: string; isMandatory: boolean }
> = {
  platform_updates: {
    label: 'Platform Updates',
    badgeBg: '#e0f2fe',
    badgeColor: '#0369a1',
    isMandatory: false,
  },
  maintenance: {
    label: 'Maintenance Notification',
    badgeBg: '#fef3c7',
    badgeColor: '#b45309',
    isMandatory: true,
  },
  announcements: {
    label: 'Important Announcement',
    badgeBg: '#ede9fe',
    badgeColor: '#6d28d9',
    isMandatory: true,
  },
  general: {
    label: 'General Business Communication',
    badgeBg: '#f1f5f9',
    badgeColor: '#334155',
    isMandatory: false,
  },
  subscription: {
    label: 'Subscription & Licensing Notice',
    badgeBg: '#d1fae5',
    badgeColor: '#047857',
    isMandatory: true,
  },
};

export interface EmailTemplateTokens {
  business_name?: string;
  business_email?: string;
  plan_name?: string;
  subscription_status?: string;
  expiry_date?: string;
  days_remaining?: string | number;
  renewal_url?: string;
  support_email?: string;
  maintenance_date?: string;
  maintenance_time?: string;
  maintenance_duration?: string;
  affected_services?: string;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function sanitizeEmailHtml(rawHtml: string): string {
  return rawHtml
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object[\s\S]*?>[\s\S]*?<\/object>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '#blocked:');
}

export function interpolateEmailTokens(template: string, tokens: EmailTemplateTokens): string {
  const brand = getBrandContactConfig();
  const map: Record<string, string> = {
    business_name: tokens.business_name || 'Valued Hospitality Partner',
    business_email: tokens.business_email || '',
    plan_name: tokens.plan_name || 'HOSPITALITY OS',
    subscription_status: tokens.subscription_status || 'active',
    expiry_date: tokens.expiry_date || 'N/A',
    days_remaining: String(tokens.days_remaining ?? ''),
    renewal_url: tokens.renewal_url || '/manager?tab=subscription',
    support_email: tokens.support_email || brand.supportEmail,
    maintenance_date: tokens.maintenance_date || '',
    maintenance_time: tokens.maintenance_time || '',
    maintenance_duration: tokens.maintenance_duration || '',
    affected_services: tokens.affected_services || 'All Hospitality OS Services',
  };

  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) =>
    key in map ? map[key] : ''
  );
}

export function htmlToPlainText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h1|h2|h3|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function renderBrandedPlatformEmail(params: {
  category: EmailCategory;
  subject: string;
  heading?: string;
  bodyHtml: string;
  imageUrl?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  maintenanceMeta?: {
    date?: string;
    time?: string;
    duration?: string;
    affectedServices?: string;
  };
  tokens: EmailTemplateTokens;
  footerText: string;
  supportEmail: string;
  unsubscribeUrl?: string;
}): { subject: string; html: string; text: string } {
  const meta = EMAIL_CATEGORY_META[params.category] || EMAIL_CATEGORY_META.general;
  const subject = interpolateEmailTokens(params.subject, params.tokens);
  const heading = interpolateEmailTokens(params.heading || params.subject, params.tokens);
  const bodyInterpolated = sanitizeEmailHtml(interpolateEmailTokens(params.bodyHtml, params.tokens));
  const ctaUrl = params.ctaUrl ? interpolateEmailTokens(params.ctaUrl, params.tokens) : '';
  const ctaLabel = params.ctaLabel ? interpolateEmailTokens(params.ctaLabel, params.tokens) : '';
  const footerLine = interpolateEmailTokens(params.footerText, params.tokens);

  const maintenanceCard =
    params.category === 'maintenance' &&
    (params.maintenanceMeta?.date || params.maintenanceMeta?.time || params.maintenanceMeta?.duration)
      ? `
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:18px 0;background:#fffbeb;border:1px solid #fcd34d;border-radius:10px;">
          <tr>
            <td style="padding:14px 16px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#78350f;line-height:1.6;">
              <div style="font-weight:700;margin-bottom:6px;text-transform:uppercase;font-size:11px;letter-spacing:0.05em;">Scheduled Maintenance Window</div>
              ${params.maintenanceMeta.date ? `<div><strong>Date:</strong> ${escapeHtml(params.maintenanceMeta.date)}</div>` : ''}
              ${params.maintenanceMeta.time ? `<div><strong>Time:</strong> ${escapeHtml(params.maintenanceMeta.time)}</div>` : ''}
              ${params.maintenanceMeta.duration ? `<div><strong>Expected Duration:</strong> ${escapeHtml(params.maintenanceMeta.duration)}</div>` : ''}
              ${params.maintenanceMeta.affectedServices ? `<div><strong>Affected Services:</strong> ${escapeHtml(params.maintenanceMeta.affectedServices)}</div>` : ''}
            </td>
          </tr>
        </table>`
      : '';

  const heroImageBlock = params.imageUrl
    ? `<div style="margin:0 0 18px 0;"><img src="${escapeHtml(params.imageUrl)}" alt="HOSPITALITY OS" style="width:100%;max-height:240px;object-fit:cover;border-radius:10px;display:block;" /></div>`
    : '';

  const ctaBlock =
    ctaUrl && ctaLabel
      ? `
        <table role="presentation" cellspacing="0" cellpadding="0" style="margin:22px 0 8px 0;">
          <tr>
            <td style="border-radius:8px;background:#0284c7;">
              <a href="${escapeHtml(ctaUrl)}" target="_blank" rel="noopener noreferrer"
                 style="display:inline-block;padding:12px 22px;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:700;color:#ffffff;text-decoration:none;">
                ${escapeHtml(ctaLabel)}
              </a>
            </td>
          </tr>
        </table>`
      : '';

  const unsubscribeSection =
    !meta.isMandatory && params.unsubscribeUrl
      ? `<div style="margin-top:10px;"><a href="${escapeHtml(params.unsubscribeUrl)}" style="color:#64748b;text-decoration:underline;">Manage optional update preferences or unsubscribe</a></div>`
      : `<div style="margin-top:8px;color:#94a3b8;">This is an essential operational/account notice for ${escapeHtml(params.tokens.business_name || 'your HOSPITALITY OS account')}.</div>`;

  const headerLogoUrl = getEmailBrandLogoUrl('mark');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f1f5f9;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background-color:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;">
          <!-- Header -->
          <tr>
            <td style="background:#031335;padding:20px 24px;border-bottom:2px solid #eab308;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="color:#ffffff;font-family:Arial,Helvetica,sans-serif;">
                    <table role="presentation" cellspacing="0" cellpadding="0">
                      <tr>
                        <td style="vertical-align:middle;padding-right:12px;">
                          <img src="${escapeHtml(headerLogoUrl)}" alt="HOSPITALITY OS" width="40" height="40" style="display:block;border-radius:10px;border:1px solid rgba(234,179,8,0.45);background:#031335;" />
                        </td>
                        <td style="vertical-align:middle;">
                          <div style="font-size:16px;font-weight:800;letter-spacing:0.03em;color:#ffffff;">HOSPITALITY <span style="color:#facc15;">OS</span></div>
                          <div style="font-size:11px;color:#cbd5e1;margin-top:2px;">GNV Worldwide • Hotel, Restaurant, Bar, Lounge &amp; Club Platform</div>
                        </td>
                      </tr>
                    </table>
                  </td>
                  <td align="right" style="vertical-align:middle;">
                    <span style="display:inline-block;padding:5px 10px;border-radius:999px;background:${meta.badgeBg};color:${meta.badgeColor};font-size:11px;font-weight:700;">
                      ${escapeHtml(meta.label)}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Content -->
          <tr>
            <td style="padding:26px 24px;color:#0f172a;font-size:14px;line-height:1.65;">
              ${heroImageBlock}
              <h1 style="margin:0 0 14px 0;font-size:20px;line-height:1.3;color:#0f172a;">${escapeHtml(heading)}</h1>
              ${maintenanceCard}
              <div style="color:#1e293b;font-size:14px;line-height:1.65;">
                ${bodyInterpolated}
              </div>
              ${ctaBlock}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:18px 24px;font-size:12px;color:#475569;line-height:1.5;">
              <div style="font-weight:700;color:#0f172a;">GNV Hospitality OS — A GNV Worldwide Innovation</div>
              <div>Support: <a href="mailto:${escapeHtml(params.supportEmail)}" style="color:#0284c7;text-decoration:none;">${escapeHtml(params.supportEmail)}</a> • General: <a href="mailto:${escapeHtml(getBrandContactConfig().generalEmail)}" style="color:#0284c7;text-decoration:none;">${escapeHtml(getBrandContactConfig().generalEmail)}</a></div>
              <div>Tel / WhatsApp: <a href="tel:${escapeHtml(getBrandContactConfig().phone.replace(/\s+/g, ''))}" style="color:#0284c7;text-decoration:none;">${escapeHtml(getBrandContactConfig().phone)}</a> • Website: <a href="${escapeHtml(getBrandContactConfig().websiteUrl)}" style="color:#0284c7;text-decoration:none;">${escapeHtml(getBrandContactConfig().websiteUrl)}</a></div>
              <div style="margin-top:6px;">${escapeHtml(footerLine)}</div>
              <div style="margin-top:4px;color:#64748b;font-size:11px;">${escapeHtml(getPlatformCopyrightText())}</div>
              ${unsubscribeSection}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const plainBody = [
    `HOSPITALITY OS — ${meta.label}`,
    heading,
    '',
    params.category === 'maintenance' && params.maintenanceMeta?.date
      ? `Maintenance Window: ${params.maintenanceMeta.date} ${params.maintenanceMeta.time || ''} (${params.maintenanceMeta.duration || ''}) | Affected: ${params.maintenanceMeta.affectedServices || 'All'}`
      : '',
    htmlToPlainText(bodyInterpolated),
    ctaUrl ? `\n${ctaLabel}: ${ctaUrl}` : '',
    '',
    `Support: ${params.supportEmail} | General: ${getBrandContactConfig().generalEmail}`,
    `Tel / WhatsApp: ${getBrandContactConfig().phone} | ${getBrandContactConfig().websiteUrl}`,
    footerLine,
    !meta.isMandatory && params.unsubscribeUrl ? `Preferences: ${params.unsubscribeUrl}` : '',
  ]
    .filter((line) => line !== '')
    .join('\n');

  return { subject, html, text: plainBody };
}

export const SYSTEM_EMAIL_TEMPLATE_SEEDS: Array<{
  code: string;
  name: string;
  category: EmailCategory;
  subjectTemplate: string;
  headingTemplate: string;
  bodyHtmlTemplate: string;
  ctaLabel: string;
  ctaUrl: string;
}> = [
  {
    code: 'tpl_platform_update',
    name: 'Platform Feature & Upgrade Announcement',
    category: 'platform_updates',
    subjectTemplate: 'New on HOSPITALITY OS: {{business_name}} Feature Upgrade',
    headingTemplate: 'New Platform Capabilities Now Available',
    bodyHtmlTemplate:
      '<p>Dear <strong>{{business_name}}</strong>,</p><p>We are excited to introduce new enhancements on <strong>HOSPITALITY OS</strong> designed to streamline your daily hotel, restaurant, bar, and accounting workflows.</p><ul><li>Faster mobile & offline POS sync across staff devices</li><li>Smart Menu weekly scheduling & QR code ordering</li><li>Centralized financial reconciliation</li></ul><p>Log in to your Manager Dashboard to explore these improvements today.</p>',
    ctaLabel: 'Open Manager Dashboard',
    ctaUrl: '/manager',
  },
  {
    code: 'tpl_maintenance_notice',
    name: 'Scheduled Platform Maintenance Notice',
    category: 'maintenance',
    subjectTemplate: 'Scheduled Maintenance Notice — HOSPITALITY OS',
    headingTemplate: 'Important System Maintenance Schedule',
    bodyHtmlTemplate:
      '<p>Dear <strong>{{business_name}}</strong>,</p><p>To keep HOSPITALITY OS fast and reliable, our engineering team will perform scheduled database and infrastructure maintenance during the window highlighted above.</p><p>Your queued offline POS orders and records remain safely protected and will sync automatically once maintenance completes.</p>',
    ctaLabel: 'Check System Status',
    ctaUrl: '/manager',
  },
  {
    code: 'tpl_important_announcement',
    name: 'Important Policy & Operational Announcement',
    category: 'announcements',
    subjectTemplate: 'Important Notice for {{business_name}} — GNV Worldwide',
    headingTemplate: 'Important Platform & Policy Update',
    bodyHtmlTemplate:
      '<p>Dear <strong>{{business_name}}</strong>,</p><p>Please review this important operational announcement regarding your HOSPITALITY OS account on the <strong>{{plan_name}}</strong> plan.</p><p>Kindly share this notice with your branch managers and accounting team.</p>',
    ctaLabel: 'Review Account Settings',
    ctaUrl: '/manager?tab=settings',
  },
  {
    code: 'tpl_subscription_reminder',
    name: 'Annual Subscription Expiry & Renewal Reminder',
    category: 'subscription',
    subjectTemplate: 'Your HOSPITALITY OS Subscription Expires Soon ({{days_remaining}} Days Left)',
    headingTemplate: 'Subscription Renewal Reminder — {{plan_name}} Plan',
    bodyHtmlTemplate:
      '<p>Dear <strong>{{business_name}}</strong>,</p><p>This is a friendly reminder that your <strong>HOSPITALITY OS</strong> (<strong>{{plan_name}}</strong>) subscription will expire on <strong>{{expiry_date}}</strong>.</p><p>You have <strong>{{days_remaining}} day(s)</strong> remaining.</p><p>To continue enjoying uninterrupted access to your hospitality management platform, kindly renew your subscription before the expiry date using Paystack or Bank Transfer.</p><p>Thank you for choosing <strong>HOSPITALITY OS</strong>.<br/>GNV Worldwide • HOSPITALITY OS Support Team</p>',
    ctaLabel: 'Renew Subscription Now',
    ctaUrl: '/manager?tab=subscription',
  },
];
