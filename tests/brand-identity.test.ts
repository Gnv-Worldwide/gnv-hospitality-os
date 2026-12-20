import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BRAND_ASSETS, getEmailBrandLogoUrl } from '@/lib/brand/assets';
import { renderBrandedPlatformEmail } from '@/lib/email/templates';
import { buildOtpEmailContent } from '@/lib/auth/otp';

function resolvePublicFile(urlPath: string): string {
  const decoded = decodeURIComponent(urlPath).replace(/^\/+/, '');
  return path.resolve(process.cwd(), 'public', decoded);
}

describe('HOSPITALITY OS — Official Brand Identity, PWA Icons & Email Logo Integration', () => {
  const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;

  afterEach(() => {
    if (prevAppUrl === undefined) {
      delete process.env.NEXT_PUBLIC_APP_URL;
    } else {
      process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
    }
  });

  it('verifies official logo asset, all central variants, and required PWA icon sizes exist on disk', () => {
    const pathsToVerify = [
      BRAND_ASSETS.originalAsset,
      BRAND_ASSETS.primaryLogo,
      BRAND_ASSETS.wideLogo,
      BRAND_ASSETS.iconMark,
      BRAND_ASSETS.favicon,
      BRAND_ASSETS.pwaIcons.icon16,
      BRAND_ASSETS.pwaIcons.icon32,
      BRAND_ASSETS.pwaIcons.icon48,
      BRAND_ASSETS.pwaIcons.appleTouch,
      BRAND_ASSETS.pwaIcons.icon192,
      BRAND_ASSETS.pwaIcons.icon512,
    ];

    for (const rel of pathsToVerify) {
      const fullPath = resolvePublicFile(rel);
      expect(fs.existsSync(fullPath)).toBe(true);
      expect(fs.statSync(fullPath).size).toBeGreaterThan(200);
    }

    const manifestRaw = fs.readFileSync(resolvePublicFile('/manifest.webmanifest'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as {
      name: string;
      background_color: string;
      icons: Array<{ src: string; sizes: string }>;
    };
    expect(manifest.name).toBe('HOSPITALITY OS');
    expect(manifest.background_color).toBe('#031335');
    for (const requiredSize of ['16x16', '32x32', '48x48', '180x180', '192x192', '512x512']) {
      const found = manifest.icons.find((i) => i.sizes === requiredSize);
      expect(found).toBeDefined();
      expect(fs.existsSync(resolvePublicFile(found!.src))).toBe(true);
    }
  });

  it('embeds absolute HTTPS official HOSPITALITY OS logo URL in platform & OTP emails when domain configured', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.hospitalityos.ng';

    expect(getEmailBrandLogoUrl('wide')).toBe('https://app.hospitalityos.ng/brand/hospitality-os-wide.png');

    const platformEmail = renderBrandedPlatformEmail({
      category: 'subscription',
      subject: 'Welcome {{business_name}}',
      bodyHtml: '<p>Hello {{business_name}}</p>',
      tokens: { business_name: 'Aurelia Grand' },
      footerText: 'GNV Worldwide',
      supportEmail: 'support@gnvworldwide.com',
    });
    expect(platformEmail.html).toContain('https://app.hospitalityos.ng/brand/hospitality-os-mark.png');
    expect(platformEmail.html).toContain('#031335');

    const otpEmail = buildOtpEmailContent({
      purpose: 'verify_email',
      code: '123456',
      fullName: 'Adaeze',
    });
    expect(otpEmail.html).toContain('https://app.hospitalityos.ng/brand/hospitality-os-wide.png');
    expect(otpEmail.html).toContain('123456');
  });
});
