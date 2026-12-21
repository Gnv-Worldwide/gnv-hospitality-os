import React from 'react';
import Link from 'next/link';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { SiteFooter } from '@/components/public/SiteFooter';
import { OFFICIAL_HOSPITALITY_CONTACT } from '@/lib/config/brand-contact';

export default function TermsPage() {
  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] flex flex-col">
      <header className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
        <Link href="/" className="min-w-0">
          <BrandLogo variant="compact" size="sm" subtitle="Terms of Service" />
        </Link>
        <div className="flex items-center gap-2 text-xs">
          <Link href="/privacy" className="px-3 py-1.5 rounded-lg border border-[var(--border-subtle)]">
            Privacy
          </Link>
          <Link href="/contact" className="px-3 py-1.5 rounded-lg bg-sky-600 text-white font-semibold">
            Contact
          </Link>
        </div>
      </header>

      <main className="flex-1 max-w-4xl w-full mx-auto px-4 sm:px-6 py-10 space-y-6 text-xs sm:text-sm leading-relaxed text-[var(--text-secondary)]">
        <h1 className="text-2xl sm:text-3xl font-bold text-[var(--text-primary)]">
          {OFFICIAL_HOSPITALITY_CONTACT.brandName} Terms of Service
        </h1>
        <p>
          These Terms govern access to and use of <strong>{OFFICIAL_HOSPITALITY_CONTACT.brandName}</strong>, a multi-tenant hospitality platform owned and operated by <strong>{OFFICIAL_HOSPITALITY_CONTACT.parentCompany}</strong> ({OFFICIAL_HOSPITALITY_CONTACT.officialWebsite}).
        </p>

        <section className="space-y-2">
          <h2 className="text-base font-bold text-[var(--text-primary)]">1. Business Accounts &amp; Annual Licensing</h2>
          <p>
            Hospitality businesses register independent tenant accounts subject to active subscription or trial licensing terms. Businesses must maintain accurate registration details and verify their primary administrative email via 6-digit OTP verification.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-bold text-[var(--text-primary)]">2. Merchant Settlement &amp; Financial Separation</h2>
          <p>
            Payments for customer hotel bookings, food orders, drinks, and services are processed directly through each business&apos;s own configured Paystack merchant account or bank accounts. {OFFICIAL_HOSPITALITY_CONTACT.parentCompany} bills solely for {OFFICIAL_HOSPITALITY_CONTACT.brandName} platform software subscriptions.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-bold text-[var(--text-primary)]">3. Accountability &amp; Acceptable Use</h2>
          <p>
            Businesses are responsible for managing staff credentials, role permissions, accurate pricing/menus, and lawful handling of guest registration records. Unauthorized cross-tenant access attempts or fraudulent transactions will result in immediate account suspension.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-bold text-[var(--text-primary)]">4. Official Platform Contact</h2>
          <p>
            General Enquiries: <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.generalEmail}`} className="text-sky-400 hover:underline">{OFFICIAL_HOSPITALITY_CONTACT.generalEmail}</a>
            <br />
            Support: <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.supportEmail}`} className="text-sky-400 hover:underline">{OFFICIAL_HOSPITALITY_CONTACT.supportEmail}</a>
            <br />
            Administration: <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.adminEmail}`} className="text-sky-400 hover:underline">{OFFICIAL_HOSPITALITY_CONTACT.adminEmail}</a>
            <br />
            Telephone / WhatsApp: <a href={OFFICIAL_HOSPITALITY_CONTACT.telHref} className="font-semibold text-[var(--text-primary)]">{OFFICIAL_HOSPITALITY_CONTACT.phone}</a>
          </p>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
