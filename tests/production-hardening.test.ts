import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { middleware } from '@/middleware';
import robots from '@/app/robots';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { isPlaceholderPublicSignupEmail } from '@/lib/auth/identity-validation';
import { seedDevelopmentDemoData } from '@/lib/db/seed';
import { sessionCookieOptions } from '@/lib/auth/session';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Production hardening guards', () => {
  it('shares secure HttpOnly session cookies between the hospitalityos.ng apex and www hosts', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const apex = sessionCookieOptions(new NextRequest('https://hospitalityos.ng/api/auth/login'));
    const www = sessionCookieOptions(new NextRequest('https://www.hospitalityos.ng/api/auth/login'));

    expect(apex).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      domain: '.hospitalityos.ng',
      maxAge: 72 * 3600,
    });
    expect(www.domain).toBe(apex.domain);
    expect(sessionCookieOptions(new NextRequest('https://hospitalityos.ng/api/auth/logout'), 0).maxAge).toBe(0);
  });

  it('rejects cron requests without the exact Bearer CRON_SECRET, even from legacy headers', async () => {
    vi.stubEnv('CRON_SECRET', 'cron-secret-with-more-than-sixteen-characters');

    expect(
      (await authorizeCronOrSuperAdmin(new NextRequest('https://hospitalityos.ng/api/cron/closing'))).authorized
    ).toBe(false);
    expect(
      (
        await authorizeCronOrSuperAdmin(
          new NextRequest('https://hospitalityos.ng/api/cron/closing', {
            headers: { 'x-cron-secret': 'cron-secret-with-more-than-sixteen-characters' },
          })
        )
      ).authorized
    ).toBe(false);
    expect(
      (
        await authorizeCronOrSuperAdmin(
          new NextRequest('https://hospitalityos.ng/api/cron/closing', {
            headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
          })
        )
      ).authorized
    ).toBe(true);

    vi.stubEnv('CRON_SECRET', '');
    expect(
      (
        await authorizeCronOrSuperAdmin(
          new NextRequest('https://hospitalityos.ng/api/cron/closing', {
            headers: { authorization: 'Bearer any-value' },
          })
        )
      ).authorized
    ).toBe(false);
  });

  it('fails demo seeding closed in production regardless of opt-in flags', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('ENABLE_DEMO_SEEDING', 'true');
    await expect(seedDevelopmentDemoData()).rejects.toThrow(/Demo seeding is disabled/);
  });

  it('blocks reserved placeholder/test identities but accepts ordinary customer addresses', () => {
    expect(isPlaceholderPublicSignupEmail('guest@hospitality.demo')).toBe(true);
    expect(isPlaceholderPublicSignupEmail('owner@example.test')).toBe(true);
    expect(isPlaceholderPublicSignupEmail('test@real-company.com')).toBe(false);
    expect(isPlaceholderPublicSignupEmail('person@example.com')).toBe(false);
  });

  it('adds a nonce-based CSP and required transport/security headers', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const response = middleware(new NextRequest('https://hospitalityos.ng/manager'));

    expect(response.headers.get('Content-Security-Policy')).toContain("'nonce-");
    expect(response.headers.get('Content-Security-Policy')).toContain("object-src 'none'");
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(response.headers.get('Strict-Transport-Security')).toContain('max-age=31536000');

    const custApiRes = middleware(new NextRequest('https://hospitalityos.ng/api/customer/checkout-options'));
    expect(custApiRes.headers.get('Cache-Control')).toContain('no-store');
    const supportRes = middleware(new NextRequest('https://hospitalityos.ng/api/support'));
    expect(supportRes.headers.get('Cache-Control')).toContain('no-store');
  });

  it('serves robots.txt allowing public pages and disallowing private portals & APIs', () => {
    const config = robots();
    const rules = Array.isArray(config.rules) ? config.rules[0] : config.rules;
    expect(rules.allow).toContain('/explore');
    expect(rules.disallow).toContain('/api/');
    expect(rules.disallow).toContain('/manager');
    expect(rules.disallow).toContain('/super-admin');
  });
});
