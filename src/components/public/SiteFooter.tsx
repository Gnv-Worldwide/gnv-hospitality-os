import React from 'react';
import Link from 'next/link';
import { Globe, Mail, Phone } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { OFFICIAL_HOSPITALITY_CONTACT, getPlatformCopyrightText } from '@/lib/config/brand-contact';

export function SiteFooter() {
  return (
    <footer className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] mt-12">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6 text-xs text-[var(--text-secondary)]">
        <div className="space-y-3">
          <BrandLogo variant="compact" size="sm" subtitle="A GNV Worldwide Innovation" />
          <p className="leading-relaxed">
            Enterprise multi-tenant hospitality operations, departmental financial isolation, smart menus, QR ordering, and delivery management.
          </p>
          <a
            href={OFFICIAL_HOSPITALITY_CONTACT.officialWebsite}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-sky-400 hover:underline font-medium"
          >
            <Globe className="w-3.5 h-3.5" />
            https://hospitalityos.ng
          </a>
        </div>

        <div className="space-y-2">
          <div className="font-bold text-[var(--text-primary)] text-sm">Official Contacts</div>
          <div className="space-y-1.5">
            <div>
              <span className="text-[var(--text-primary)] font-medium">General Enquiries: </span>
              <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.generalEmail}`} className="text-sky-400 hover:underline break-all">
                {OFFICIAL_HOSPITALITY_CONTACT.generalEmail}
              </a>
            </div>
            <div>
              <span className="text-[var(--text-primary)] font-medium">Customer Support: </span>
              <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.supportEmail}`} className="text-sky-400 hover:underline break-all">
                {OFFICIAL_HOSPITALITY_CONTACT.supportEmail}
              </a>
            </div>
            <div>
              <span className="text-[var(--text-primary)] font-medium">Administration: </span>
              <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.adminEmail}`} className="text-sky-400 hover:underline break-all">
                {OFFICIAL_HOSPITALITY_CONTACT.adminEmail}
              </a>
            </div>
            <div className="flex items-center gap-1.5 pt-1">
              <Phone className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <a href={OFFICIAL_HOSPITALITY_CONTACT.telHref} className="font-semibold text-[var(--text-primary)] hover:text-sky-400">
                {OFFICIAL_HOSPITALITY_CONTACT.phone}
              </a>
              <span className="text-[11px]">(Tel / WhatsApp)</span>
            </div>
          </div>
        </div>

        <div className="space-y-2">
          <div className="font-bold text-[var(--text-primary)] text-sm">Platform Portals</div>
          <ul className="space-y-1.5">
            <li><Link href="/explore" className="hover:text-sky-400">Explore Businesses</Link></li>
            <li><Link href="/register-business" className="hover:text-sky-400">Register a Business</Link></li>
            <li><Link href="/register" className="hover:text-sky-400">Create Customer Account</Link></li>
            <li><Link href="/staff/login" className="hover:text-sky-400">Staff &amp; Operations Sign In</Link></li>
            <li><Link href="/login" className="hover:text-sky-400">Customer / CEO Sign In</Link></li>
          </ul>
        </div>

        <div className="space-y-2">
          <div className="font-bold text-[var(--text-primary)] text-sm">Company &amp; Policies</div>
          <ul className="space-y-1.5">
            <li><Link href="/about" className="hover:text-sky-400">About {OFFICIAL_HOSPITALITY_CONTACT.platformName}</Link></li>
            <li><Link href="/contact" className="hover:text-sky-400 inline-flex items-center gap-1"><Mail className="w-3 h-3" /> Contact Us</Link></li>
            <li><Link href="/support" className="hover:text-sky-400">Support &amp; Knowledge Base</Link></li>
            <li><Link href="/privacy" className="hover:text-sky-400">Privacy Policy</Link></li>
            <li><Link href="/terms" className="hover:text-sky-400">Terms of Service</Link></li>
          </ul>
        </div>
      </div>

      <div className="border-t border-[var(--border-subtle)] py-4 px-4 sm:px-6 text-center text-[11px] text-[var(--text-secondary)]">
        {getPlatformCopyrightText()} • {OFFICIAL_HOSPITALITY_CONTACT.platformName} •{' '}
        <a href={OFFICIAL_HOSPITALITY_CONTACT.officialWebsite} className="text-sky-400 hover:underline">
          https://www.hospitalityos.ng
        </a>{' '}
        • Support: {OFFICIAL_HOSPITALITY_CONTACT.supportEmail} • {OFFICIAL_HOSPITALITY_CONTACT.phone}
      </div>
    </footer>
  );
}
