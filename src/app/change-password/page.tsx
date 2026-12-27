'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { KeyRound, LogOut, ShieldAlert, ShieldCheck } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { checkClientAuthMe } from '@/lib/auth/client-session';
import { recordFreshLoginActivity } from '@/lib/auth/inactivity-session';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';

export default function ChangePasswordPage() {
  const router = useRouter();
  const [checking, setChecking] = useState(true);
  const [userSummary, setUserSummary] = useState<{
    id: string;
    fullName: string;
    email: string;
    role: string | null;
    portalType: string;
  } | null>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let active = true;
    (async () => {
      const authCheck = await checkClientAuthMe();
      if (!active) return;
      if (authCheck.status === 'unauthenticated') {
        router.replace('/login');
        return;
      }
      if (authCheck.status === 'transient_error') {
        setError('Unable to verify session status right now. Please refresh.');
        setChecking(false);
        return;
      }
      if (!authCheck.user.mustChangePassword) {
        router.replace(resolveAuthorizedPortalPath(authCheck.user));
        return;
      }
      setUserSummary({
        id: String(authCheck.user.userId || authCheck.user.id || ''),
        fullName: String(authCheck.user.fullName || 'Team Member'),
        email: String(authCheck.user.email || ''),
        role: authCheck.user.role ? String(authCheck.user.role) : null,
        portalType: String(authCheck.user.portalType || 'staff'),
      });
      setChecking(false);
    })();
    return () => {
      active = false;
    };
  }, [router]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (newPassword.length < 6 || newPassword.length > 128) {
      setError('New password must be between 6 and 128 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('New password and confirmation password do not match.');
      return;
    }
    if (newPassword === currentPassword) {
      setError('Your new password must be different from your temporary password.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword, confirmPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to update password.');
        return;
      }
      recordFreshLoginActivity(userSummary?.id || null);
      router.replace(data.redirectTo || '/staff');
    } catch {
      setError('Network error while updating password. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSignOut = async () => {
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    router.replace('/login');
  };

  if (checking) {
    return (
      <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-4 text-xs text-[var(--text-secondary)]">
        Verifying account security status...
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-amber-500/35 bg-[var(--bg-surface)] p-7 space-y-5 shadow-2xl">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>

        <div className="space-y-2">
          <div className="inline-flex items-center gap-2 rounded-full bg-amber-500/15 border border-amber-500/35 px-3 py-1 text-[11px] font-semibold text-amber-300">
            <ShieldAlert className="w-3.5 h-3.5" /> First-Login Security Activation Required
          </div>
          <h1 className="text-2xl font-bold tracking-tight">Create New Password</h1>
          <p className="text-xs text-[var(--text-secondary)]">
            Your account was created with a temporary password. You must set a private password before accessing any
            dashboard or business records.
          </p>
          {userSummary && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-xs flex items-center justify-between gap-2">
              <div>
                <div className="font-semibold">{userSummary.fullName}</div>
                <div className="text-[11px] text-[var(--text-secondary)]">{userSummary.email}</div>
              </div>
              {userSummary.role && (
                <span className="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 text-[10px] font-semibold uppercase">
                  {userSummary.role.replace(/_/g, ' ')}
                </span>
              )}
            </div>
          )}
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-400">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-[var(--text-secondary)]">Current Temporary Password</label>
            <PasswordInput
              required
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              placeholder="Enter the temporary password issued to you"
              leadingIcon={<KeyRound className="w-4 h-4 text-[var(--text-secondary)]" />}
              className="text-sm focus:border-amber-500"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-[var(--text-secondary)]">New Password</label>
            <PasswordInput
              required
              minLength={6}
              maxLength={128}
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="Choose a strong new password (6–128 chars)"
              leadingIcon={<ShieldCheck className="w-4 h-4 text-[var(--text-secondary)]" />}
              className="text-sm focus:border-emerald-500"
            />
            <p className="text-[11px] text-[var(--text-secondary)]">
              Must be 6–128 characters, different from your temporary password, and not a common password.
            </p>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-[var(--text-secondary)]">Confirm New Password</label>
            <PasswordInput
              required
              minLength={6}
              maxLength={128}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="Re-enter your new password"
              leadingIcon={<ShieldCheck className="w-4 h-4 text-[var(--text-secondary)]" />}
              className="text-sm focus:border-emerald-500"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 py-2.5 text-sm font-semibold text-white transition"
          >
            {submitting ? 'Activating Account...' : 'Save New Password & Continue'}
          </button>
        </form>

        <div className="pt-2 border-t border-[var(--border-subtle)] flex items-center justify-between text-xs text-[var(--text-secondary)]">
          <Link href="/forgot-password" className="text-sky-400 hover:underline font-medium">
            Forgot temporary password?
          </Link>
          <button
            type="button"
            onClick={handleSignOut}
            className="inline-flex items-center gap-1 text-rose-400 hover:text-rose-300 font-medium"
          >
            <LogOut className="w-3.5 h-3.5" /> Sign Out
          </button>
        </div>
        <AuthCopyrightFooter />
      </div>
    </div>
  );
}
