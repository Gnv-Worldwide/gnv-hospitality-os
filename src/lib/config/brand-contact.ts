/**
 * Official HOSPITALITY OS (GNV Worldwide) brand & contact configuration.
 * Server and client safe (no private secrets; email override keys read only on server).
 */
export const OFFICIAL_HOSPITALITY_CONTACT = {
  brandName: 'HOSPITALITY OS',
  platformName: 'GNV Hospitality OS',
  parentCompany: 'GNV Worldwide',
  officialWebsite: 'https://www.hospitalityos.ng',
  generalEmail: 'info@hospitalityos.ng',
  supportEmail: 'support@hospitalityos.ng',
  adminEmail: 'admin@hospitalityos.ng',
  noreplyEmail: 'no-reply@hospitalityos.ng',
  verifiedResendSenderEmail: 'no-reply@send.gnvworldwide.com',
  phone: '+234 9100788490',
  whatsappHref: 'https://wa.me/2349100788490',
  telHref: 'tel:+2349100788490',
} as const;

export const PLATFORM_LAUNCH_YEAR = 2027;

/**
 * Returns the active public copyright year (2027 minimum for the 1 January 2027 launch,
 * advancing automatically in subsequent calendar years).
 */
export function getPlatformCopyrightYear(date: Date = new Date()): number {
  return Math.max(PLATFORM_LAUNCH_YEAR, date.getFullYear());
}

/**
 * Returns the standard platform copyright line for footers, portals, auth flows, and emails.
 */
export function getPlatformCopyrightText(date: Date = new Date()): string {
  return `© ${getPlatformCopyrightYear(date)} ${OFFICIAL_HOSPITALITY_CONTACT.parentCompany}. All Rights Reserved.`;
}

export function getBrandContactConfig() {
  const generalEmail = process.env.EMAIL_GENERAL?.trim() || OFFICIAL_HOSPITALITY_CONTACT.generalEmail;
  const supportEmail =
    process.env.EMAIL_SUPPORT?.trim() ||
    process.env.GNV_SUPPORT_EMAIL?.trim() ||
    OFFICIAL_HOSPITALITY_CONTACT.supportEmail;
  const adminEmail = process.env.EMAIL_ADMIN?.trim() || OFFICIAL_HOSPITALITY_CONTACT.adminEmail;
  const replyToEmail = process.env.EMAIL_REPLY_TO?.trim() || supportEmail;
  const phone = process.env.GNV_SUPPORT_PHONE?.trim() || OFFICIAL_HOSPITALITY_CONTACT.phone;
  const websiteUrl =
    process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, '') ||
    OFFICIAL_HOSPITALITY_CONTACT.officialWebsite;

  return {
    brandName: OFFICIAL_HOSPITALITY_CONTACT.brandName,
    platformName: OFFICIAL_HOSPITALITY_CONTACT.platformName,
    parentCompany: OFFICIAL_HOSPITALITY_CONTACT.parentCompany,
    websiteUrl,
    generalEmail,
    supportEmail,
    adminEmail,
    replyToEmail,
    noreplyEmail: OFFICIAL_HOSPITALITY_CONTACT.noreplyEmail,
    verifiedResendSenderEmail: OFFICIAL_HOSPITALITY_CONTACT.verifiedResendSenderEmail,
    phone,
  };
}
