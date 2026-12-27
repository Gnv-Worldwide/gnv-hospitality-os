import React from 'react';
import Link from 'next/link';
import { ShieldCheck, Layers, WifiOff, ArrowRight, Building2, UserCheck, Users } from 'lucide-react';
import { BusinessDirectory } from '@/components/public/BusinessDirectory';
import { SiteFooter } from '@/components/public/SiteFooter';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { ThemeToggleButton } from '@/components/ui/ThemeToggleButton';
import { queryPublicBusinesses, type PublicBusinessListing } from '@/lib/domain/public-directory';

export const revalidate = 30;

export default async function HomePage() {
  let initialBusinesses: PublicBusinessListing[] | undefined;
  try {
    initialBusinesses = await queryPublicBusinesses();
  } catch {
    initialBusinesses = undefined;
  }
  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)]">
      {/* Top Navigation */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 backdrop-blur-md">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <Link href="/" className="flex items-center gap-2.5 min-w-0">
            <BrandLogo variant="compact" size="md" priority subtitle="GNV Hospitality OS • GNV Worldwide" />
          </Link>

          <nav className="flex items-center gap-2 sm:gap-3 text-xs sm:text-sm">
            <Link href="/explore" className="px-3 py-1.5 rounded-lg hover:bg-[var(--bg-elevated)] font-medium">
              Directory
            </Link>
            <Link href="/about" className="hidden md:inline-block px-3 py-1.5 rounded-lg hover:bg-[var(--bg-elevated)] font-medium">
              About
            </Link>
            <Link href="/contact" className="hidden md:inline-block px-3 py-1.5 rounded-lg hover:bg-[var(--bg-elevated)] font-medium">
              Contact
            </Link>
            <Link href="/staff/login" className="px-3 py-1.5 rounded-lg hover:bg-[var(--bg-elevated)] font-medium">
              Staff Portal
            </Link>
            <Link href="/login" className="px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] font-medium">
              Sign In
            </Link>
            <Link
              href="/register-business"
              className="px-3.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-semibold"
            >
              Register Business
            </Link>
            <ThemeToggleButton />
          </nav>
        </div>
      </header>

      {/* Hero + Portal Access */}
      <section className="max-w-7xl mx-auto px-4 sm:px-6 pt-10 pb-8 space-y-8">
        <div className="rounded-3xl border border-amber-400/25 bg-gradient-to-br from-[#031335] via-[#071c47] to-slate-950 text-white p-6 sm:p-10 shadow-2xl">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-8">
          <div className="max-w-2xl space-y-4">
            <div className="inline-flex items-center gap-2 rounded-full bg-sky-500/15 border border-sky-400/30 px-3 py-1 text-xs text-sky-300 font-medium">
              <ShieldCheck className="w-3.5 h-3.5" />
              Anti-Theft Audit Trail • Recipe & Fractional Bar Inventory • Automated Shift Closing
            </div>
            <h1 className="text-3xl sm:text-5xl font-bold tracking-tight leading-tight">
              The Operating System for Hotels, Restaurants, Bars & Clubs
            </h1>
            <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
              Eliminate stock leakages, isolate department accountability, auto-route customer orders to Kitchen, Bar &
              Reception, close shifts automatically at your configured cutoff hour, and operate seamlessly online or offline.
            </p>
            <div className="flex flex-wrap gap-3 pt-2">
              <Link
                href="/register-business"
                className="inline-flex items-center gap-2 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 px-5 py-3 text-sm font-bold transition"
              >
                <Building2 className="w-4 h-4" />
                Onboard Your Property
                <ArrowRight className="w-4 h-4" />
              </Link>
              <Link
                href="/explore"
                className="inline-flex items-center gap-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 px-5 py-3 text-sm font-semibold transition"
              >
                Browse Registered Venues
              </Link>
              <Link
                href="/staff/login"
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/30 text-emerald-300 px-5 py-3 text-sm font-semibold transition"
              >
                <UserCheck className="w-4 h-4" />
                Staff & CEO Sign In
              </Link>
            </div>
          </div>
          <div className="flex justify-center lg:justify-end shrink-0">
            <BrandLogo variant="full" size="xl" priority />
          </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mt-8 pt-6 border-t border-white/10 text-xs">
            <div className="flex items-start gap-3">
              <Layers className="w-5 h-5 text-sky-400 shrink-0" />
              <div>
                <div className="font-semibold text-white">Department Isolation & Split Routing</div>
                <p className="text-slate-400 mt-0.5">
                  Food auto-routes to Kitchen, drinks to Bar, rooms to Reception — under one master order reference.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0" />
              <div>
                <div className="font-semibold text-white">Loss Prevention Alert Centre</div>
                <p className="text-slate-400 mt-0.5">
                  Detects cash mismatches, stock variances, repeated damages, and unclosed shifts with immutable logs.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <WifiOff className="w-5 h-5 text-amber-400 shrink-0" />
              <div>
                <div className="font-semibold text-white">Offline-Ready PWA with Safe Sync</div>
                <p className="text-slate-400 mt-0.5">
                  IndexedDB queues offline POS orders and syncs idempotently without duplicate sales or deductions.
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Directory Section */}
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
            <div>
              <h2 className="text-2xl font-bold tracking-tight">Discover Registered Hospitality Businesses</h2>
              <p className="text-sm text-[var(--text-secondary)]">
                Book hotel rooms, order meals & drinks, or explore verified lounges and clubs.
              </p>
            </div>
            <Link href="/register" className="inline-flex items-center gap-1.5 text-xs font-semibold text-sky-400 hover:underline">
              <Users className="w-3.5 h-3.5" /> Create Customer Account
            </Link>
          </div>
          <BusinessDirectory compact initialBusinesses={initialBusinesses} />
        </div>
      </section>
      <SiteFooter />
    </div>
  );
}
