'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Lock, Mail } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { PlatformMfaGate, type PlatformMfaPromptState } from '@/components/platform/PlatformMfaGate';
import { recordFreshLoginActivity } from '@/lib/auth/inactivity-session';

function safeInternalNextPath(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\') || trimmed.includes('\r') || trimmed.includes('\n')) {
    return null;
  }
  return trimmed;
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextUrl = safeInternalNextPath(searchParams.get('next'));
  const resetSuccess = searchParams.get('reset') === '1';
  const inactivityTimeoutLogout = searchParams.get('reason') === 'inactivity';
  const resetEmailParam = (searchParams.get('email') || '').trim().toLowerCase();

  const [email, setEmail] = useState(resetEmailParam);
  const [emailLockedToReset, setEmailLockedToReset] = useState(Boolean(resetSuccess && resetEmailParam));
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [unverifiedEmail, setUnverifiedEmail] = useState('');
  const [resendingOtp, setResendingOtp] = useState(false);
  const [mfaPrompt, setMfaPrompt] = useState<PlatformMfaPromptState | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (resetSuccess && resetEmailParam) {
      setEmail(resetEmailParam);
      setEmailLockedToReset(true);
    }
  }, [resetSuccess, resetEmailParam]);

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
        body: JSON.stringify({ email: cleanEmail, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.code === 'EMAIL_NOT_VERIFIED' && data.email) {
          setUnverifiedEmail(String(data.email));
        }
        setError(data.error || 'Sign in failed');
        return;
      }
      if (data.requiresMfaEnrollment && data.enrollmentToken) {
        setMfaPrompt({
          mode: 'enroll',
          enrollmentToken: String(data.enrollmentToken),
          email: cleanEmail,
        });
        return;
      }
      if (data.requiresMfa && data.challengeToken) {
        setMfaPrompt({
          mode: 'challenge',
          challengeToken: String(data.challengeToken),
          email: cleanEmail,
        });
        return;
      }
      recordFreshLoginActivity(data.user?.id ? String(data.user.id) : null);
      if (data.requiresPasswordChange || data.redirectTo === '/change-password') {
        router.push('/change-password');
        return;
      }
      router.push(nextUrl || data.redirectTo || '/customer');
    } finally {
      setLoading(false);
    }
  };

  const handleResendAndVerify = async () => {
    const targetEmail = unverifiedEmail || email;
    if (!targetEmail) return;
    setResendingOtp(true);
    try {
      await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'resend', email: targetEmail }),
      });
      router.push(`/verify-email?email=${encodeURIComponent(targetEmail)}`);
    } finally {
      setResendingOtp(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-7 space-y-6 shadow-2xl">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>
        <div className="space-y-1">
          <Link href="/" className="text-xs font-semibold text-sky-400 hover:underline">
            ← Back to HOSPITALITY OS
          </Link>
          <h1 className="text-2xl font-bold tracking-tight pt-1">Sign In</h1>
          <p className="text-xs text-[var(--text-secondary)]">
            Customers, Managers & CEOs are automatically routed to their authorized portal.
          </p>
        </div>

        {inactivityTimeoutLogout && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-300">
            You were automatically signed out after 5 minutes of inactivity. Sign in to resume.
          </div>
        )}

        {resetSuccess && (
          <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-400">
            {resetEmailParam
              ? `Password updated successfully for ${resetEmailParam}. Please sign in with your new password.`
              : 'Password updated successfully. Please sign in with your new password.'}
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-400 space-y-2">
            <div>{error}</div>
            {unverifiedEmail && (
              <button
                type="button"
                disabled={resendingOtp}
                onClick={handleResendAndVerify}
                className="inline-flex items-center rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-300 px-3 py-1.5 text-xs font-semibold hover:bg-amber-500/30"
              >
                {resendingOtp ? 'Sending 6-Digit Code...' : 'Resend OTP & Verify Email →'}
              </button>
            )}
          </div>
        )}

        {mfaPrompt ? (
          <PlatformMfaGate
            prompt={mfaPrompt}
            onBackToLogin={() => {
              setMfaPrompt(null);
              setPassword('');
              setError('');
            }}
            onSwitchPrompt={setMfaPrompt}
            onSuccess={(payload) => {
              recordFreshLoginActivity(payload.userId || null);
              if (payload.requiresPasswordChange || payload.redirectTo === '/change-password') {
                router.push('/change-password');
                return;
              }
              router.push(nextUrl || payload.redirectTo || '/super-admin');
            }}
          />
        ) : (
        <form onSubmit={handleSubmit} className="space-y-4 text-sm">
          <div>
            <div className="flex justify-between items-center mb-1">
              <label className="text-xs text-[var(--text-secondary)]">Email Address</label>
              {emailLockedToReset && (
                <button
                  type="button"
                  onClick={() => setEmailLockedToReset(false)}
                  className="text-xs text-sky-400 hover:underline"
                >
                  Use another email
                </button>
              )}
            </div>
            <div className="relative">
              <Mail className="w-4 h-4 text-[var(--text-secondary)] absolute left-3 top-3" />
              <input
                type="email"
                name="email"
                required
                readOnly={emailLockedToReset}
                autoComplete={emailLockedToReset ? 'off' : 'username'}
                autoCapitalize="none"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className={`w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-9 pr-3 py-2.5 ${
                  emailLockedToReset ? 'opacity-90 cursor-not-allowed' : ''
                }`}
              />
            </div>
          </div>

          <div>
            <div className="flex justify-between items-center mb-1">
              <label className="text-xs text-[var(--text-secondary)]">Password</label>
              <Link href="/forgot-password" className="text-xs text-sky-400 hover:underline">
                Forgot password?
              </Link>
            </div>
            <PasswordInput
              name="password"
              required
              autoComplete={resetSuccess ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              leadingIcon={<Lock className="w-4 h-4 text-[var(--text-secondary)]" />}
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-semibold disabled:opacity-50"
          >
            {loading ? 'Signing in...' : 'Sign In'}
          </button>
        </form>
        )}

        <div className="pt-4 border-t border-[var(--border-subtle)] flex flex-col gap-2 text-xs text-[var(--text-secondary)]">
          <div className="flex justify-between">
            <span>New guest?</span>
            <Link href="/register" className="text-sky-400 font-semibold hover:underline">
              Create Customer Account
            </Link>
          </div>
          <div className="flex justify-between">
            <span>Own a hotel, bar, or restaurant?</span>
            <Link href="/register-business" className="text-emerald-400 font-semibold hover:underline">
              Register Business
            </Link>
          </div>
          <div className="flex justify-between">
            <span>Department employee?</span>
            <Link href="/staff/login" className="text-amber-400 font-semibold hover:underline">
              Dedicated Staff Login →
            </Link>
          </div>
        </div>
        <AuthCopyrightFooter />
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--bg-app)]" />}>
      <LoginForm />
    </Suspense>
  );
}
