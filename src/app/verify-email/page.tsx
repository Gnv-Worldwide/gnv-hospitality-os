'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { MailCheck, RefreshCw, ShieldCheck } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';

function VerifyEmailForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialEmail = searchParams.get('email') || '';
  const initialDeliveryFailed = searchParams.get('delivery') === 'failed';
  const nextUrl = searchParams.get('next') || '/manager';

  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState('');
  const [cooldown, setCooldown] = useState(initialEmail && !initialDeliveryFailed ? 60 : 0);
  const [message, setMessage] = useState('');
  const [error, setError] = useState(
    initialDeliveryFailed
      ? 'We could not deliver your initial verification email. Please confirm your email address and tap Resend Verification Code.'
      : ''
  );
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setInterval(() => {
      setCooldown((c) => (c > 0 ? c - 1 : 0));
    }, 1000);
    return () => clearInterval(t);
  }, [cooldown]);

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'verify', email, code, next: nextUrl }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Verification failed');
        return;
      }
      setMessage(
        (data.redirectTo || nextUrl) === '/customer'
          ? 'Email verified successfully! Redirecting to your customer account...'
          : 'Email verified successfully! Redirecting to your business dashboard...'
      );
      router.push(data.redirectTo || nextUrl);
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    if (!email || cooldown > 0 || resending) return;
    setError('');
    setMessage('');
    setResending(true);
    try {
      const res = await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'resend', email }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not resend verification code');
        return;
      }
      setCooldown(Number(data.cooldownSeconds || 60));
      if (data.warning) {
        setError(data.warning);
      } else {
        setMessage(data.message || 'A new 6-digit verification code has been sent.');
      }
    } finally {
      setResending(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-7 space-y-6 shadow-2xl">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>
        <div className="space-y-2">
          <div className="inline-flex items-center gap-2 rounded-full bg-sky-500/15 border border-sky-400/30 px-3 py-1 text-[11px] font-semibold text-sky-400">
            <ShieldCheck className="w-3.5 h-3.5" />
            Email Verification Required
          </div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
            <MailCheck className="w-6 h-6 text-sky-400" />
            Verify Your Email
          </h1>
          <p className="text-xs text-[var(--text-secondary)]">
            Enter the 6-digit OTP verification code sent to{' '}
            <strong className="text-[var(--text-primary)]">{email || 'your business email'}</strong>. Codes expire in 10 minutes.
          </p>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-400">
            {error}
          </div>
        )}
        {message && (
          <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-400">
            {message}
          </div>
        )}

        <form onSubmit={handleVerify} className="space-y-4 text-sm">
          <div>
            <label className="block text-xs text-[var(--text-secondary)] mb-1">Registered Email Address</label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="ceo@yourhotel.com"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
            />
          </div>

          <div>
            <label className="block text-xs text-[var(--text-secondary)] mb-1">6-Digit Verification Code</label>
            <input
              type="text"
              inputMode="numeric"
              pattern="\d{6}"
              maxLength={6}
              required
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="123456"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-3 text-center text-xl font-mono font-bold tracking-[0.4em]"
            />
          </div>

          <button
            type="submit"
            disabled={loading || code.length !== 6}
            className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-semibold disabled:opacity-50"
          >
            {loading ? 'Verifying Code...' : 'Verify Email & Access Dashboard'}
          </button>
        </form>

        <div className="flex items-center justify-between pt-3 border-t border-[var(--border-subtle)] text-xs">
          <button
            type="button"
            disabled={cooldown > 0 || resending || !email}
            onClick={handleResend}
            className="inline-flex items-center gap-1.5 font-semibold text-sky-400 hover:underline disabled:opacity-50 disabled:no-underline"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${resending ? 'animate-spin' : ''}`} />
            {cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
          </button>
          <Link href="/login" className="text-[var(--text-secondary)] hover:underline">
            Back to Sign In
          </Link>
        </div>
        <AuthCopyrightFooter />
      </div>
    </div>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--bg-app)]" />}>
      <VerifyEmailForm />
    </Suspense>
  );
}
