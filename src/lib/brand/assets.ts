export const BRAND_ASSETS = {
  name: 'HOSPITALITY OS',
  shortName: 'HospitalityOS',
  operator: 'GNV Worldwide',
  tagline: 'Hotel • Restaurant • Bar • Lounge • Club',
  originalAsset: '/images/Luxury%20Hospitality%20OS%20Branding.png',
  primaryLogo: '/brand/hospitality-os-logo.png',
  wideLogo: '/brand/hospitality-os-wide.png',
  iconMark: '/brand/hospitality-os-mark.png',
  primaryLogoWebp: '/brand/hospitality-os-logo.webp',
  wideLogoWebp: '/brand/hospitality-os-wide.webp',
  iconMarkWebp: '/brand/hospitality-os-mark.webp',
  favicon: '/favicon.ico',
  pwaIcons: {
    icon16: '/icons/icon-16.png',
    icon32: '/icons/icon-32.png',
    icon48: '/icons/icon-48.png',
    appleTouch: '/icons/apple-touch-icon.png',
    icon192: '/icons/icon-192.png',
    icon512: '/icons/icon-512.png',
  },
  colors: {
    navyPrimary: '#031335',
    navyElevated: '#071c47',
    goldAccent: '#eab308',
    goldText: '#facc15',
    goldBorder: 'rgba(234, 179, 8, 0.35)',
  },
} as const;

export function getPublicBrandBaseUrl(): string {
  const configured =
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.APP_BASE_URL ||
    process.env.VERCEL_URL ||
    '';
  if (!configured) return '';
  const trimmed = configured.trim().replace(/\/$/, '');
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export function getEmailBrandLogoUrl(variant: 'wide' | 'mark' | 'full' = 'wide'): string {
  const rel =
    variant === 'mark'
      ? BRAND_ASSETS.iconMark
      : variant === 'full'
        ? BRAND_ASSETS.primaryLogo
        : BRAND_ASSETS.wideLogo;
  const base = getPublicBrandBaseUrl();
  return base ? `${base}${rel}` : rel;
}
