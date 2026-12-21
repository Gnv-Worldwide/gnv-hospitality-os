/**
 * Official HOSPITALITY OS (GNV Worldwide) brand & contact configuration.
 * Server and client safe (no private secrets; email override keys read only on server).
 */
export const OFFICIAL_HOSPITALITY_CONTACT = {
  brandName: 'HOSPITALITY OS',
  parentCompany: 'GNV Worldwide',
  officialWebsite: 'https://hospitalityos.ng',
  generalEmail: 'info@hospitalityos.ng',
  supportEmail: 'support@hospitalityos.ng',
  adminEmail: 'admin@hospitalityos.ng',
  noreplyEmail: 'no-reply@hospitalityos.ng',
  verifiedResendSenderEmail: 'no-reply@send.gnvworldwide.com',
  phone: '+234 9100788490',
  whatsappHref: 'https://wa.me/2349100788490',
  telHref: 'tel:+2349100788490',
} as const;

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
