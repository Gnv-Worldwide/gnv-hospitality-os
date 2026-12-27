'use client';

import React, { Suspense, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ShieldCheck, Lock, Mail } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { recordFreshLoginActivity } from '@/lib/auth/inactivity-session';

function safeInternalNextPath(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\') || trimmed.includes('\r') || trimmed.includes('\n')) {
    return null;
  }
  return trimmed;
}

function StaffLoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextUrl = safeInternalNextPath(searchParams.get('next'));
  const inactivityTimeoutLogout = searchParams.get('reason') === 'inactivity';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [unverifiedEmail, setUnverifiedEmail] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim().toLowerCase();
    setEmail(cleanEmail);
    setError('');
    setUnverifiedEmail('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, password, portal: 'staff' }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.code === 'EMAIL_NOT_VERIFIED' && data.email) {
          setUnverifiedEmail(String(data.email));
        }
        setError(data.error || 'Authentication failed');
        return;
      }
      recordFreshLoginActivity(data.user?.id ? String(data.user.id) : null);
      if (data.requiresPasswordChange || data.redirectTo === '/change-password') {
        router.push('/change-password');
        return;
      }
      router.push(nextUrl || data.redirectTo || '/staff');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-sky-500/30 bg-[var(--bg-surface)] p-7 space-y-6 shadow-2xl">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>
        <div className="space-y-2">
          <div className="inline-flex items-center gap-2 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-3 py-1 text-[11px] text-emerald-400 font-semibold">
            <ShieldCheck className="w-3.5 h-3.5" /> Individual Employee Portal
          </div>
          <h1 className="text-2xl font-bold tracking-tight">Staff & Operations Sign In</h1>
          <p className="text-xs text-[var(--text-secondary)]">
            Sign in with your personal employee credentials. All actions are logged to your individual account.
          </p>
        </div>

        {inactivityTimeoutLogout && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-300">
            You were automatically signed out after 5 minutes of inactivity. Sign in to resume.
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-400 space-y-2">
            <div>{error}</div>
            {unverifiedEmail && (
              <button
                type="button"
                onClick={async () => {
                  await fetch('/api/auth/verify-email', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action: 'resend', email: unverifiedEmail }),
                  });
                  router.push(`/verify-email?email=${encodeURIComponent(unverifiedEmail)}`);
                }}
                className="inline-flex items-center rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-300 px-3 py-1.5 text-xs font-semibold"
              >
                Resend OTP & Verify Email →
              </button>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4 text-sm">
          <div>
            <label className="block text-xs text-[var(--text-secondary)] mb-1">Staff Email</label>
            <div className="relative">
              <Mail className="w-4 h-4 text-[var(--text-secondary)] absolute left-3 top-3" />
              <input
                type="email"
                name="email"
                required
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="employee@property.com"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-9 pr-3 py-2.5"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs text-[var(--text-secondary)] mb-1">Password</label>
            <PasswordInput
              name="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              leadingIcon={<Lock className="w-4 h-4 text-[var(--text-secondary)]" />}
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-semibold disabled:opacity-50"
          >
            {loading ? 'Verifying Credentials...' : 'Enter Department Dashboard'}
          </button>
        </form>

        <div className="flex justify-between text-xs text-[var(--text-secondary)] pt-2 border-t border-[var(--border-subtle)]">
          <Link href="/" className="hover:underline">
            ← Home
          </Link>
          <Link href="/forgot-password" className="text-sky-400 hover:underline">
            Reset Password
          </Link>
        </div>
        <AuthCopyrightFooter />
      </div>
    </div>
  );
}

export default function StaffLoginPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--bg-app)]" />}>
      <StaffLoginForm />
    </Suspense>
  );
}
