'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { KeyRound, RefreshCw } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';
import { PasswordInput } from '@/components/ui/PasswordInput';

export default function ForgotPasswordPage() {
  const router = useRouter();
  const [step, setStep] = useState<'request' | 'confirm'>('request');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [cooldown, setCooldown] = useState(0);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setInterval(() => {
      setCooldown((c) => (c > 0 ? c - 1 : 0));
    }, 1000);
    return () => clearInterval(t);
  }, [cooldown]);

  const handleRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim().toLowerCase();
    setEmail(cleanEmail);
    setError('');
    setMessage('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'request', email: cleanEmail }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Request failed');
        return;
      }
      setMessage(data.message || 'If an account exists with that email, a verification code has been sent.');
      setCooldown(Number(data.cooldownSeconds || 60));
      setStep('confirm');
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || cooldown > 0 || loading) return;
    setError('');
    setMessage('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'resend', email: cleanEmail }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not resend code');
        return;
      }
      setCooldown(Number(data.cooldownSeconds || 60));
      setMessage(data.message || 'If an account exists with that email, a verification code has been sent.');
    } finally {
      setLoading(false);
    }
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim().toLowerCase();
    setEmail(cleanEmail);
    setError('');
    setMessage('');
    if (newPassword !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setLoading(true);
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'confirm',
          email: cleanEmail,
          code: code.trim(),
          newPassword,
          confirmPassword,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Password reset failed');
        return;
      }
      router.push(`/login?reset=1&email=${encodeURIComponent(cleanEmail)}`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-7 space-y-5 shadow-2xl">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>
        <div>
          <Link href="/login" className="text-xs font-semibold text-sky-400 hover:underline">
            ← Back to Sign In
          </Link>
          <h1 className="text-2xl font-bold pt-1 flex items-center gap-2">
            <KeyRound className="w-5 h-5 text-sky-400" />
            Reset Password
          </h1>
          <p className="text-xs text-[var(--text-secondary)] mt-1">
            {step === 'request'
              ? 'Enter your registered email address to receive a 6-digit verification code.'
              : `Enter the 6-digit code sent to ${email} and choose your new password.`}
          </p>
        </div>

        {error && (
          <div className="rounded-xl bg-rose-500/10 border border-rose-500/40 p-3 text-xs text-rose-400">
            {error}
          </div>
        )}
        {message && (
          <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/40 p-3 text-xs text-emerald-400">
            {message}
          </div>
        )}

        {step === 'request' ? (
          <form onSubmit={handleRequest} className="space-y-4 text-sm">
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Registered Email</label>
              <input
                type="email"
                name="email"
                required
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@hotel.com"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-semibold disabled:opacity-50"
            >
              {loading ? 'Sending Verification Code...' : 'Send 6-Digit Reset Code'}
            </button>
          </form>
        ) : (
          <form onSubmit={handleConfirm} className="space-y-4 text-sm">
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">6-Digit OTP Code</label>
              <input
                type="text"
                inputMode="numeric"
                pattern="\d{6}"
                maxLength={6}
                required
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="123456"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 text-center text-lg font-mono font-bold tracking-[0.35em]"
              />
            </div>
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">New Password (min 6 chars)</label>
              <PasswordInput
                name="newPassword"
                required
                minLength={6}
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
              />
            </div>
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Confirm New Password</label>
              <PasswordInput
                name="confirmPassword"
                required
                minLength={6}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
              />
            </div>
            <button
              type="submit"
              disabled={loading || code.length !== 6}
              className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-semibold disabled:opacity-50"
            >
              {loading ? 'Updating Password...' : 'Verify Code & Reset Password'}
            </button>

            <div className="flex items-center justify-between pt-2 text-xs">
              <button
                type="button"
                disabled={cooldown > 0 || loading}
                onClick={handleResend}
                className="inline-flex items-center gap-1.5 font-semibold text-sky-400 hover:underline disabled:opacity-50"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                {cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
              </button>
              <button
                type="button"
                onClick={() => setStep('request')}
                className="text-[var(--text-secondary)] hover:underline"
              >
                Change email
              </button>
            </div>
          </form>
        )}
        <AuthCopyrightFooter />
      </div>
    </div>
  );
}
