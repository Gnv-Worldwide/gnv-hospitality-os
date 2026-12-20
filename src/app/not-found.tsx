import React from 'react';
import Link from 'next/link';
import { BrandLogo } from '@/components/ui/BrandLogo';

export default function NotFoundPage() {
  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-7 space-y-5 shadow-2xl text-center">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>
        <div className="space-y-1.5">
          <div className="text-xs font-bold uppercase tracking-wider text-amber-400">404 • Page Not Found</div>
          <h1 className="text-xl font-bold">We could not find that page</h1>
          <p className="text-xs text-[var(--text-secondary)]">
            Verify the address or return to your HOSPITALITY OS portal.
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-2.5 text-xs">
          <Link
            href="/"
            className="px-4 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-semibold"
          >
            Home Directory
          </Link>
          <Link
            href="/login"
            className="px-4 py-2.5 rounded-xl border border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] font-medium"
          >
            Sign In
          </Link>
        </div>
      </div>
    </div>
  );
}
