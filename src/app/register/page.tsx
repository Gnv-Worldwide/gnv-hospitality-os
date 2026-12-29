'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { MailCheck, RefreshCw, ShieldCheck } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { OFFICIAL_HOSPITALITY_CONTACT } from '@/lib/config/brand-contact';

export default function CustomerRegisterPage() {
  const router = useRouter();
  const [step, setStep] = useState<'register' | 'verify'>('register');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [cooldown, setCooldown] = useState(0);
  const [message, setMessage] = useState('');
  const [deliveryWarning, setDeliveryWarning] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [verifiedSuccess, setVerifiedSuccess] = useState(false);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setInterval(() => {
      setCooldown((c) => (c > 0 ? c - 1 : 0));
    }, 1000);
    return () => clearInterval(t);
  }, [cooldown]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setDeliveryWarning('');
    setLoading(true);
    try {
      const cleanEmail = email.trim().toLowerCase();
      setEmail(cleanEmail);
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fullName: fullName.trim(), email: cleanEmail, phone: phone.trim(), password }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Registration failed');
        return;
      }
      if (data.requiresEmailVerification) {
        setStep('verify');
        if (data.emailDeliveryWarning) {
          setDeliveryWarning(String(data.emailDeliveryWarning));
          setCooldown(0);
        } else {
          setMessage(
            data.message || 'If this email is eligible for registration, a 6-digit verification code has been sent.'
          );
          setCooldown(Number(data.cooldownSeconds ?? 60));
        }
        return;
      }
      router.push(data.redirectTo || '/customer');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setDeliveryWarning('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'verify', email, code: code.trim(), next: '/customer' }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Invalid or expired verification code.');
        return;
      }
      setVerifiedSuccess(true);
      setMessage('Email verified successfully! Redirecting to your customer account...');
      router.push(data.redirectTo || '/customer');
    } finally {
      setLoading(false);
    }
  };

  const handleResendOtp = async () => {
    if (!email || cooldown > 0 || resending) return;
    setError('');
    setMessage('');
    setDeliveryWarning('');
    setResending(true);
    try {
      const res = await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'resend', email }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not resend verification code.');
        return;
      }
      setCooldown(Number(data.cooldownSeconds || 60));
      if (data.warning) {
        setDeliveryWarning(String(data.warning));
      } else {
        setMessage(data.message || 'If this email needs verification, a 6-digit verification code has been sent.');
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
        <div>
          <Link href="/" className="text-xs font-semibold text-sky-400 hover:underline">
            ← Back to Directory
          </Link>
          {step === 'verify' ? (
            <div className="space-y-2 pt-2">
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
                <strong className="text-[var(--text-primary)]">{email}</strong>. Codes expire in 10 minutes.
              </p>
            </div>
          ) : (
            <>
              <h1 className="text-2xl font-bold tracking-tight pt-1">Create Customer Account</h1>
              <p className="text-xs text-[var(--text-secondary)]">
                Book hotel rooms, order meals & drinks, and track receipts across venues. Email verification is required.
              </p>
            </>
          )}
        </div>

        {deliveryWarning && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-300">
            {deliveryWarning}
          </div>
        )}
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

        {step === 'register' ? (
          <form onSubmit={handleSubmit} className="space-y-3.5 text-sm">
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Full Name</label>
              <input
                type="text"
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
              />
            </div>
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Email</label>
              <input
                type="email"
                name="email"
                required
                autoComplete="email"
                autoCapitalize="none"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
              />
            </div>
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Phone Number</label>
              <input
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
              />
            </div>
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Password (min 6 chars)</label>
              <PasswordInput
                name="password"
                required
                minLength={6}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-semibold disabled:opacity-50"
            >
              {loading ? 'Creating Account...' : 'Create Account'}
            </button>
          </form>
        ) : (
          <form onSubmit={handleVerifyOtp} className="space-y-4 text-sm">
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">6-Digit Verification Code</label>
              <input
                type="text"
                inputMode="numeric"
                pattern="\d{6}"
                maxLength={6}
                required
                disabled={verifiedSuccess}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="123456"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-3 text-center text-xl font-mono font-bold tracking-[0.4em]"
              />
            </div>
            <button
              type="submit"
              disabled={loading || verifiedSuccess || code.length !== 6}
              className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-semibold disabled:opacity-50"
            >
              {loading ? 'Verifying Code...' : verifiedSuccess ? 'Verified!' : 'Verify Email & Access Account'}
            </button>
            <div className="flex items-center justify-between pt-2 border-t border-[var(--border-subtle)] text-xs">
              <button
                type="button"
                disabled={cooldown > 0 || resending || verifiedSuccess}
                onClick={handleResendOtp}
                className="inline-flex items-center gap-1.5 font-semibold text-sky-400 hover:underline disabled:opacity-50 disabled:no-underline"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${resending ? 'animate-spin' : ''}`} />
                {cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
              </button>
              <Link href={`/verify-email?email=${encodeURIComponent(email)}&next=%2Fcustomer`} className="text-[var(--text-secondary)] hover:underline">
                Open dedicated verifier
              </Link>
            </div>
          </form>
        )}

        <div className="text-xs text-center text-[var(--text-secondary)] space-y-2">
          <div>
            Already registered?{' '}
            <Link href="/login" className="text-sky-400 font-semibold hover:underline">
              Sign In
            </Link>
          </div>
          <div className="pt-2 border-t border-[var(--border-subtle)] text-[11px]">
            Support:{' '}
            <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.supportEmail}`} className="text-sky-400 hover:underline">
              {OFFICIAL_HOSPITALITY_CONTACT.supportEmail}
            </a>{' '}
            • {OFFICIAL_HOSPITALITY_CONTACT.phone} •{' '}
            <Link href="/privacy" className="hover:underline">Privacy</Link> •{' '}
            <Link href="/terms" className="hover:underline">Terms</Link>
          </div>
          <AuthCopyrightFooter compact />
        </div>
      </div>
    </div>
  );
}
