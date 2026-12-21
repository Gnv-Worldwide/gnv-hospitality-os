import React from 'react';
import Link from 'next/link';
import { BusinessDirectory } from '@/components/public/BusinessDirectory';
import { SiteFooter } from '@/components/public/SiteFooter';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { queryPublicBusinesses, type PublicBusinessListing } from '@/lib/domain/public-directory';

export const revalidate = 30;

export default async function ExplorePage() {
  let initialBusinesses: PublicBusinessListing[] | undefined;
  try {
    initialBusinesses = await queryPublicBusinesses();
  } catch {
    initialBusinesses = undefined;
  }

  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)]">
      <header className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 sm:px-6 h-16 flex items-center justify-between gap-2">
        <Link href="/" className="min-w-0">
          <BrandLogo variant="compact" size="sm" priority subtitle="Registered Venues Directory" />
        </Link>
        <div className="flex items-center gap-3 text-xs sm:text-sm">
          <Link href="/customer" className="px-3 py-1.5 rounded-lg border border-[var(--border-subtle)]">
            Customer Portal
          </Link>
          <Link href="/login" className="px-3 py-1.5 rounded-lg bg-sky-600 text-white font-semibold">
            Sign In
          </Link>
        </div>
      </header>
      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-8 space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Explore Hotels, Restaurants, Bars & Clubs</h1>
          <p className="text-sm text-[var(--text-secondary)]">
            Each venue runs its own isolated operations on HOSPITALITY OS.
          </p>
        </div>
        <BusinessDirectory initialBusinesses={initialBusinesses} />
      </main>
      <SiteFooter />
    </div>
  );
}
