'use client';

import React, { useCallback, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { LayoutGrid, LogOut, Menu, Moon, Sun, X } from 'lucide-react';
import { useTheme } from './ThemeProvider';
import { OfflineSyncBar } from './OfflineSyncBar';
import { NotificationBell } from './NotificationBell';
import { SessionInactivityGuard } from './SessionInactivityGuard';
import { clearSensitiveOfflineCache } from '@/lib/offline/idb';
import { clearStoredSessionActivity } from '@/lib/auth/inactivity-session';
import type { ClientSessionPolicy } from '@/lib/auth/session-config';
import { BrandLogo } from './BrandLogo';
import { OFFICIAL_HOSPITALITY_CONTACT, getPlatformCopyrightText } from '@/lib/config/brand-contact';

export interface NavItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  badge?: number | string;
}

export function PortalShell({
  portalTitle,
  subtitle,
  businessLogoUrl,
  userId,
  userName,
  userRoleLabel,
  sessionPolicy,
  logoutRedirectPath = '/login',
  navItems,
  activeTab,
  onSelectTab,
  showOfflineBar = false,
  onSynced,
  children,
}: {
  portalTitle: string;
  subtitle: string;
  businessLogoUrl?: string;
  userId?: string | null;
  userName: string;
  userRoleLabel: string;
  sessionPolicy?: ClientSessionPolicy | null;
  logoutRedirectPath?: string;
  navItems: NavItem[];
  activeTab: string;
  onSelectTab: (id: string) => void;
  showOfflineBar?: boolean;
  onSynced?: () => void;
  children: React.ReactNode;
}) {
  const { theme, toggleTheme } = useTheme();
  const [mobileOpen, setMobileOpen] = useState(false);
  const router = useRouter();

  const handleLogout = useCallback(
    async (reason: 'inactivity' | 'manual' = 'manual') => {
      clearStoredSessionActivity(userId);
      try {
        await fetch('/api/auth/logout', { method: 'POST' });
      } catch {
        // Proceed cleanly even if offline when timeout expires
      } finally {
        await clearSensitiveOfflineCache();
        const dest =
          reason === 'inactivity'
            ? `${logoutRedirectPath}${logoutRedirectPath.includes('?') ? '&' : '?'}reason=inactivity`
            : logoutRedirectPath;
        router.push(dest);
      }
    },
    [logoutRedirectPath, router, userId]
  );

  const primaryMobileNav = navItems.slice(0, 4);
  const hasMoreTabs = navItems.length > 4;

  const sidebarContent = (
    <div className="flex flex-col h-full">
      <div className="px-4 py-4 pr-12 lg:pr-4 border-b border-[var(--border-subtle)] bg-[#031335]/40">
        <Link href="/" className="block min-w-0">
          <BrandLogo variant="compact" size="md" subtitle={portalTitle} />
        </Link>
      </div>

      <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
        {navItems.map((item) => {
          const active = item.id === activeTab;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                onSelectTab(item.id);
                setMobileOpen(false);
              }}
              className={`w-full flex items-center justify-between px-3 py-2.5 min-h-[42px] rounded-xl text-sm font-medium transition ${
                active
                  ? 'bg-sky-500/15 text-sky-400 border border-sky-500/30'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
              }`}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <span className="shrink-0">{item.icon}</span>
                <span className="truncate">{item.label}</span>
              </span>
              {item.badge !== undefined && Number(item.badge) > 0 && (
                <span className="rounded-full bg-rose-500/20 text-rose-400 px-2 py-0.5 text-[11px] font-semibold shrink-0">
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="p-3 border-t border-[var(--border-subtle)] space-y-2">
        <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
          <div className="text-xs font-semibold truncate">{userName}</div>
          <div className="text-[11px] text-[var(--text-secondary)] truncate">{userRoleLabel}</div>
        </div>
        <button
          type="button"
          onClick={() => void handleLogout('manual')}
          className="w-full flex items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] py-2.5 text-xs font-medium text-[var(--text-secondary)] hover:text-rose-400 hover:border-rose-500/40 transition"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Sign Out</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-[var(--bg-app)] text-[var(--text-primary)]">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] sticky top-0 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile & Tablet Navigation Drawer */}
      <SessionInactivityGuard
        userId={userId}
        policy={sessionPolicy}
        onSignOut={(reason) => handleLogout(reason)}
      />
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="w-72 max-w-[85vw] bg-[var(--bg-surface)] border-r border-[var(--border-subtle)] h-full relative">
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              aria-label="Close navigation menu"
              className="absolute top-4 right-3 p-2 rounded-lg border border-[var(--border-subtle)]"
            >
              <X className="w-4 h-4" />
            </button>
            {sidebarContent}
          </div>
          <div className="flex-1 bg-black/50 backdrop-blur-xs" onClick={() => setMobileOpen(false)} />
        </div>
      )}

      {/* Main Column */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="no-print sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 backdrop-blur-md px-3 sm:px-6 py-2.5 sm:py-3 flex items-center justify-between gap-2 sm:gap-3">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="lg:hidden p-2 rounded-xl border border-[var(--border-subtle)] min-w-[40px] min-h-[40px] flex items-center justify-center shrink-0"
              aria-label="Open menu"
            >
              <Menu className="w-4 h-4" />
            </button>
            {businessLogoUrl ? (
              <img
                src={businessLogoUrl}
                alt={portalTitle}
                className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl object-cover border border-[var(--border-subtle)] shrink-0"
              />
            ) : (
              <BrandLogo variant="icon" size="sm" className="lg:hidden" />
            )}
            <div className="min-w-0">
              <h1 className="text-sm sm:text-lg font-semibold truncate">{portalTitle}</h1>
              <p className="text-[11px] sm:text-xs text-[var(--text-secondary)] truncate hidden xs:block sm:block">{subtitle}</p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            {showOfflineBar && <OfflineSyncBar onSynced={onSynced} />}
            <NotificationBell />
            <button
              type="button"
              onClick={toggleTheme}
              className="p-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-elevated)] transition min-w-[38px] min-h-[38px] flex items-center justify-center"
              aria-label="Toggle theme"
            >
              {theme === 'dark' ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-700" />}
            </button>
          </div>
        </header>

        <main className="flex-1 p-3 sm:p-6 pb-24 lg:pb-8 max-w-[1440px] w-full mx-auto min-w-0">
          {children}
          <footer className="no-print mt-10 pt-4 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
            <span>
              {getPlatformCopyrightText()} • {OFFICIAL_HOSPITALITY_CONTACT.platformName} •{' '}
              <a href={OFFICIAL_HOSPITALITY_CONTACT.officialWebsite} className="text-sky-400 hover:underline">
                https://www.hospitalityos.ng
              </a>
            </span>
            <span className="flex flex-wrap items-center gap-3">
              <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.supportEmail}`} className="hover:text-sky-400">
                {OFFICIAL_HOSPITALITY_CONTACT.supportEmail}
              </a>
              <a href={OFFICIAL_HOSPITALITY_CONTACT.telHref} className="hover:text-sky-400">
                {OFFICIAL_HOSPITALITY_CONTACT.phone}
              </a>
              <Link href="/support" className="hover:text-sky-400">Support</Link>
              <Link href="/privacy" className="hover:text-sky-400">Privacy</Link>
              <Link href="/terms" className="hover:text-sky-400">Terms</Link>
            </span>
          </footer>
        </main>

        {/* Mobile & Tablet One-Hand Bottom Navigation Bar */}
        {navItems.length > 0 && (
          <nav
            aria-label="Primary mobile navigation"
            className="no-print lg:hidden fixed bottom-0 left-0 right-0 z-30 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 backdrop-blur-md pb-safe"
          >
            <div className="flex items-stretch justify-around px-1">
              {primaryMobileNav.map((item) => {
                const active = item.id === activeTab;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectTab(item.id)}
                    className={`relative flex-1 flex flex-col items-center justify-center gap-0.5 py-2 px-1 min-h-[56px] text-[10px] font-medium transition ${
                      active ? 'text-sky-400' : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    <span className="relative">
                      {item.icon}
                      {item.badge !== undefined && Number(item.badge) > 0 && (
                        <span className="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[9px] font-bold flex items-center justify-center">
                          {Number(item.badge) > 99 ? '99+' : item.badge}
                        </span>
                      )}
                    </span>
                    <span className="truncate max-w-[68px]">{item.label}</span>
                    {active && <span className="absolute top-0 left-3 right-3 h-0.5 rounded-full bg-sky-400" />}
                  </button>
                );
              })}
              {hasMoreTabs && (
                <button
                  type="button"
                  onClick={() => setMobileOpen(true)}
                  className="flex-1 flex flex-col items-center justify-center gap-0.5 py-2 px-1 min-h-[56px] text-[10px] font-medium text-[var(--text-secondary)]"
                >
                  <LayoutGrid className="w-4 h-4" />
                  <span>More ({navItems.length - 4})</span>
                </button>
              )}
            </div>
          </nav>
        )}
      </div>
    </div>
  );
}
