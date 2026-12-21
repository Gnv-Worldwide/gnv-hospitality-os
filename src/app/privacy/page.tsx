import React from 'react';
import Link from 'next/link';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { SiteFooter } from '@/components/public/SiteFooter';
import { OFFICIAL_HOSPITALITY_CONTACT } from '@/lib/config/brand-contact';

export default function PrivacyPage() {
  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] flex flex-col">
      <header className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
        <Link href="/" className="min-w-0">
          <BrandLogo variant="compact" size="sm" subtitle="Privacy & Data Protection" />
        </Link>
        <div className="flex items-center gap-2 text-xs">
          <Link href="/terms" className="px-3 py-1.5 rounded-lg border border-[var(--border-subtle)]">
            Terms
          </Link>
          <Link href="/contact" className="px-3 py-1.5 rounded-lg bg-sky-600 text-white font-semibold">
            Contact
          </Link>
        </div>
      </header>

      <main className="flex-1 max-w-4xl w-full mx-auto px-4 sm:px-6 py-10 space-y-6 text-xs sm:text-sm leading-relaxed text-[var(--text-secondary)]">
        <h1 className="text-2xl sm:text-3xl font-bold text-[var(--text-primary)]">
          {OFFICIAL_HOSPITALITY_CONTACT.brandName} Privacy Policy
        </h1>
        <p>
          Operated by <strong>{OFFICIAL_HOSPITALITY_CONTACT.parentCompany}</strong> ({OFFICIAL_HOSPITALITY_CONTACT.officialWebsite}). This Privacy Policy explains how personal, guest, employee, and business operational data is collected, isolated, encrypted, and retained across the {OFFICIAL_HOSPITALITY_CONTACT.brandName} platform.
        </p>

        <section className="space-y-2">
          <h2 className="text-base font-bold text-[var(--text-primary)]">1. Multi-Tenant Data Isolation</h2>
          <p>
            Registered hospitality businesses control their own isolated operational environment. One hotel, restaurant, bar, or lounge cannot access another business&apos;s bookings, orders, financial ledgers, inventory, or customer records.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-bold text-[var(--text-primary)]">2. Hotel Guest Registration &amp; Identification Protection</h2>
          <p>
            For online hotel room bookings, only Full Name and Phone Number are universally mandatory. Where a property requests additional identification details (such as NIN, Driver&apos;s Licence, or International Passport), numbers and uploaded documents are protected with AES-256-GCM encryption, stored in private non-public storage buckets, accessed strictly by authorized reception/management staff via short-lived signed links, logged for audit, and subject to automated retention purging.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-bold text-[var(--text-primary)]">3. Payment Credentials &amp; Security</h2>
          <p>
            Merchant API secret keys are stored encrypted server-side and never exposed in browser bundles. Customer bookings and orders settle through the respective business&apos;s configured payment provider.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-bold text-[var(--text-primary)]">4. Privacy Enquiries &amp; Data Requests</h2>
          <p>
            For privacy, data access, correction, or deletion enquiries, contact our support and administration team:
            <br />
            Support Email: <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.supportEmail}`} className="text-sky-400 hover:underline">{OFFICIAL_HOSPITALITY_CONTACT.supportEmail}</a>
            <br />
            Administration Email: <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.adminEmail}`} className="text-sky-400 hover:underline">{OFFICIAL_HOSPITALITY_CONTACT.adminEmail}</a>
            <br />
            Telephone / WhatsApp: <a href={OFFICIAL_HOSPITALITY_CONTACT.telHref} className="font-semibold text-[var(--text-primary)]">{OFFICIAL_HOSPITALITY_CONTACT.phone}</a>
          </p>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
