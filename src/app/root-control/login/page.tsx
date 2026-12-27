'use client';

import React, { Suspense, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Crown, Lock, Mail } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { PlatformMfaGate, type PlatformMfaPromptState } from '@/components/platform/PlatformMfaGate';
import { recordFreshLoginActivity } from '@/lib/auth/inactivity-session';

function RootLoginContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextUrl = searchParams.get('next');
  const safeNext = nextUrl && nextUrl.startsWith('/root-control') ? nextUrl : '/root-control';

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [mfaPrompt, setMfaPrompt] = useState<PlatformMfaPromptState | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim().toLowerCase();
    setEmail(cleanEmail);
    setError('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, password, portal: 'root_control' }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Root Control access denied.');
        return;
      }
      if (data.requiresMfaEnrollment && data.enrollmentToken) {
        setMfaPrompt({ mode: 'enroll', enrollmentToken: String(data.enrollmentToken), email: cleanEmail });
        return;
      }
      if (data.requiresMfa && data.challengeToken) {
        setMfaPrompt({ mode: 'challenge', challengeToken: String(data.challengeToken), email: cleanEmail });
        return;
      }
      setError('Mandatory TOTP MFA verification is required.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-purple-500/40 bg-[var(--bg-surface)] p-7 space-y-6 shadow-2xl">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-1.5 rounded-full bg-purple-500/15 border border-purple-400/40 px-3 py-1 text-[11px] font-semibold text-purple-200">
            <Crown className="w-3.5 h-3.5" /> Level 1 Platform Governance
          </div>
          <h1 className="text-2xl font-bold tracking-tight">GNV Root Control Centre</h1>
          <p className="text-xs text-[var(--text-secondary)]">
            Restricted strictly to the verified Level 1 Root Admin. Every session and action is immutably audited.
          </p>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
            {error}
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
              router.push(safeNext || payload.redirectTo || '/root-control');
            }}
          />
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4 text-sm">
            <div>
              <label className="text-xs text-[var(--text-secondary)]">Root Admin Email</label>
              <div className="relative mt-1">
                <Mail className="w-4 h-4 text-[var(--text-secondary)] absolute left-3 top-3" />
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="root@hospitalityos.ng"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-9 pr-3 py-2.5"
                />
              </div>
            </div>
            <div>
              <label className="text-xs text-[var(--text-secondary)]">Password</label>
              <div className="mt-1">
                <PasswordInput
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••••••"
                  leadingIcon={<Lock className="w-4 h-4 text-[var(--text-secondary)]" />}
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-xl bg-purple-600 hover:bg-purple-500 text-white py-2.5 font-semibold disabled:opacity-50"
            >
              {loading ? 'Verifying...' : 'Proceed to Hardware / TOTP 2FA'}
            </button>
          </form>
        )}

        <div className="pt-3 border-t border-[var(--border-subtle)] flex justify-between text-xs text-[var(--text-secondary)]">
          <Link href="/gnv-staff/login" className="text-sky-400 hover:underline">← GNV Staff Login</Link>
          <Link href="/login" className="hover:underline">Main Portal</Link>
        </div>
        <AuthCopyrightFooter />
      </div>
    </div>
  );
}

export default function RootControlLoginPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--bg-app)]" />}>
      <RootLoginContent />
    </Suspense>
  );
}
