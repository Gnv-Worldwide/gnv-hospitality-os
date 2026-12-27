'use client';

import React from 'react';
import Link from 'next/link';
import { OFFICIAL_HOSPITALITY_CONTACT, getPlatformCopyrightText } from '@/lib/config/brand-contact';

export function AuthCopyrightFooter({ compact = false }: { compact?: boolean }) {
  return (
    <div className="pt-3 border-t border-[var(--border-subtle)] text-center text-[11px] text-[var(--text-secondary)] space-y-1">
      {!compact && (
        <div>
          <span className="font-semibold text-[var(--text-primary)]">
            {OFFICIAL_HOSPITALITY_CONTACT.platformName}
          </span>
          {' • '}
          <Link href="/privacy" className="hover:text-sky-400">
            Privacy
          </Link>
          {' • '}
          <Link href="/terms" className="hover:text-sky-400">
            Terms
          </Link>
          {' • '}
          <Link href="/support" className="hover:text-sky-400">
            Support
          </Link>
        </div>
      )}
      <div>{getPlatformCopyrightText()}</div>
    </div>
  );
}
