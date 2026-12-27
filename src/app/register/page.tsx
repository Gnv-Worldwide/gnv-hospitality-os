'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { OFFICIAL_HOSPITALITY_CONTACT } from '@/lib/config/brand-contact';

export default function CustomerRegisterPage() {
  const router = useRouter();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const cleanEmail = email.trim().toLowerCase();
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
      router.push(data.redirectTo || '/customer');
    } finally {
      setLoading(false);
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
          <h1 className="text-2xl font-bold tracking-tight pt-1">Create Customer Account</h1>
          <p className="text-xs text-[var(--text-secondary)]">
            Book hotel rooms, order meals & drinks, and track receipts across venues.
          </p>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-400">
            {error}
          </div>
        )}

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
