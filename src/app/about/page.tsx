import React from 'react';
import Link from 'next/link';
import { Building2, Layers, ShieldCheck, Smartphone } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { SiteFooter } from '@/components/public/SiteFooter';
import { OFFICIAL_HOSPITALITY_CONTACT } from '@/lib/config/brand-contact';

export default function AboutPage() {
  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] flex flex-col">
      <header className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
        <Link href="/" className="min-w-0">
          <BrandLogo variant="compact" size="sm" subtitle="About HOSPITALITY OS" />
        </Link>
        <div className="flex items-center gap-2 text-xs">
          <Link href="/contact" className="px-3 py-1.5 rounded-lg border border-[var(--border-subtle)]">
            Contact Us
          </Link>
          <Link href="/register-business" className="px-3 py-1.5 rounded-lg bg-sky-600 text-white font-semibold">
            Register Business
          </Link>
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-10 space-y-8">
        <section className="space-y-3">
          <div className="text-xs font-bold uppercase tracking-wider text-sky-400">
            {OFFICIAL_HOSPITALITY_CONTACT.parentCompany} • Commercial Hospitality Platform
          </div>
          <h1 className="text-3xl font-bold tracking-tight">About {OFFICIAL_HOSPITALITY_CONTACT.brandName}</h1>
          <p className="text-sm sm:text-base text-[var(--text-secondary)] leading-relaxed">
            <strong>{OFFICIAL_HOSPITALITY_CONTACT.brandName}</strong> is an enterprise multi-tenant hospitality management SaaS platform developed and operated by{' '}
            <strong>{OFFICIAL_HOSPITALITY_CONTACT.parentCompany}</strong> ({OFFICIAL_HOSPITALITY_CONTACT.officialWebsite}). It equips hotels, restaurants, bars, lounges, clubs, resorts, guest houses, and event centres with strict departmental accountability, real-time inventory protection, white-label online ordering, and centralized financial controls.
          </p>
        </section>

        <section className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs sm:text-sm">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2">
            <Building2 className="w-5 h-5 text-sky-400" />
            <h2 className="font-bold text-base">True Multi-Tenant Isolation</h2>
            <p className="text-[var(--text-secondary)]">
              Every registered hospitality company operates inside its own tenant boundary with isolated staff roles, branches, departments, inventory, customer records, and merchant payment settlements.
            </p>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2">
            <Layers className="w-5 h-5 text-emerald-400" />
            <h2 className="font-bold text-base">Direct Business Merchant Settlement</h2>
            <p className="text-[var(--text-secondary)]">
              Customer room bookings, food orders, and bar bills settle directly into each property&apos;s own Paystack merchant account and registered bank accounts—strictly separated from GNV Worldwide platform software licensing.
            </p>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2">
            <ShieldCheck className="w-5 h-5 text-amber-400" />
            <h2 className="font-bold text-base">Anti-Theft &amp; Stock Variance Audit</h2>
            <p className="text-[var(--text-secondary)]">
              Every void, price adjustment, refund, wastage log, cashier close, and physical inventory count is audited and tied to individual staff identities.
            </p>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2">
            <Smartphone className="w-5 h-5 text-purple-400" />
            <h2 className="font-bold text-base">Mobile-First &amp; Offline Resilient</h2>
            <p className="text-[var(--text-secondary)]">
              Responsive across smartphones, tablets, and desktops with idempotent offline POS synchronization for uninterrupted service.
            </p>
          </div>
        </section>

        <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-xs sm:text-sm space-y-2">
          <h2 className="font-bold text-base">Official Platform Contacts</h2>
          <p className="text-[var(--text-secondary)]">
            Website: <a href={OFFICIAL_HOSPITALITY_CONTACT.officialWebsite} className="text-sky-400 hover:underline">{OFFICIAL_HOSPITALITY_CONTACT.officialWebsite}</a>
            <br />
            General Enquiries: <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.generalEmail}`} className="text-sky-400 hover:underline">{OFFICIAL_HOSPITALITY_CONTACT.generalEmail}</a>
            <br />
            Customer Support: <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.supportEmail}`} className="text-sky-400 hover:underline">{OFFICIAL_HOSPITALITY_CONTACT.supportEmail}</a>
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
