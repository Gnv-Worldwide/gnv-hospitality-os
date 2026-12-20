'use client';

import React from 'react';
import Link from 'next/link';
import { BrandLogo } from '@/components/ui/BrandLogo';

export default function GlobalErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-amber-400/30 bg-[var(--bg-surface)] p-7 space-y-5 shadow-2xl text-center">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>
        <div className="space-y-1.5">
          <h1 className="text-xl font-bold">Something went wrong</h1>
          <p className="text-xs text-[var(--text-secondary)]">
            {error?.message || 'An unexpected application error occurred.'}
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-2.5 text-xs">
          <button
            type="button"
            onClick={() => reset()}
            className="px-4 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-semibold"
          >
            Try Again
          </button>
          <Link
            href="/"
            className="px-4 py-2.5 rounded-xl border border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] font-medium"
          >
            Return Home
          </Link>
        </div>
      </div>
    </div>
  );
}
