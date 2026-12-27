'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Clock, ShieldCheck } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { PlatformMfaGate, type PlatformMfaPromptState } from '@/components/platform/PlatformMfaGate';
import { recordFreshLoginActivity } from '@/lib/auth/inactivity-session';

function GnvStaffAcceptInviteContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get('token') || '';

  const [invite, setInvite] = useState<{
    email: string;
    fullName: string;
    roleSlug: string;
    roleName: string;
    hierarchyLevel: number;
    department: string;
    jobTitle: string;
    status: string;
    expiresAt: string;
  } | null>(null);
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [mfaPrompt, setMfaPrompt] = useState<PlatformMfaPromptState | null>(null);

  useEffect(() => {
    let active = true;
    if (!token) {
      setError('Invitation token is missing from URL.');
      setLoading(false);
      return;
    }
    fetch(`/api/root-control/invitations/accept?token=${encodeURIComponent(token)}`)
      .then(async (r) => {
        const j = await r.json();
        if (!active) return;
        if (!r.ok) {
          setError(j.error || 'Could not verify invitation.');
          return;
        }
        setInvite(j.invitation);
        setFullName(String(j.invitation?.fullName || ''));
      })
      .catch(() => active && setError('Network error loading invitation details.'))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [token]);

  const handleAccept = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (password.length < 12) {
      setError('Platform account passwords must be at least 12 characters with mixed case, number, and symbol.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/root-control/invitations/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password, fullName, phone }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || 'Could not accept invitation.');
        return;
      }
      if (json.mfaEnrollmentToken && invite) {
        setMfaPrompt({
          mode: 'enroll',
          enrollmentToken: String(json.mfaEnrollmentToken),
          email: invite.email,
        });
        return;
      }
      router.push('/gnv-staff/login');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-sky-500/30 bg-[var(--bg-surface)] p-7 space-y-5 shadow-2xl">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>

        {loading ? (
          <div className="py-8 text-center text-xs text-[var(--text-secondary)]">Verifying GNV staff invitation...</div>
        ) : mfaPrompt ? (
          <PlatformMfaGate
            prompt={mfaPrompt}
            onBackToLogin={() => router.push('/gnv-staff/login')}
            onSwitchPrompt={setMfaPrompt}
            onSuccess={(payload) => {
              recordFreshLoginActivity(payload.userId || null);
              router.push(payload.redirectTo || '/gnv-staff');
            }}
          />
        ) : error && !invite ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 text-xs text-rose-300">
              {error}
            </div>
            <Link href="/gnv-staff/login" className="block text-center text-xs text-sky-400 hover:underline">
              Go to GNV Staff Login →
            </Link>
          </div>
        ) : invite ? (
          <>
            <div className="space-y-1.5">
              <div className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/15 border border-sky-400/30 px-3 py-1 text-[11px] font-semibold text-sky-300">
                <ShieldCheck className="w-3.5 h-3.5" /> GNV Platform Staff Onboarding
              </div>
              <h1 className="text-xl font-bold">{invite.roleName}</h1>
              <p className="text-xs text-[var(--text-secondary)]">
                Verified Work Email: <strong className="font-mono">{invite.email}</strong> • Dept:{' '}
                <strong>{invite.department}</strong> (Level {invite.hierarchyLevel})
              </p>
              <div className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                <Clock className="w-3.5 h-3.5 text-amber-400" />
                <span>
                  Status: <strong className="uppercase">{invite.status}</strong> • Expires:{' '}
                  {new Date(invite.expiresAt).toLocaleString()}
                </span>
              </div>
            </div>

            {error && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {error}
              </div>
            )}

            {invite.status !== 'pending' ? (
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-amber-200 space-y-2">
                <div>This invitation is currently <strong>{invite.status}</strong>. Contact your Super Admin or Root Admin to resend a new invitation link.</div>
                <Link href="/gnv-staff/login" className="inline-block text-sky-300 font-semibold hover:underline">
                  Already activated? Sign in →
                </Link>
              </div>
            ) : (
              <form onSubmit={handleAccept} className="space-y-3 text-xs">
                <div>
                  <label className="text-[11px] text-[var(--text-secondary)]">Full Name</label>
                  <input
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-[var(--text-secondary)]">Phone</label>
                  <input
                    type="text"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="+234..."
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-[var(--text-secondary)]">
                    Create Strong Password (min 12 chars, upper, lower, number, symbol)
                  </label>
                  <div className="mt-1">
                    <PasswordInput
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Set your personal password"
                    />
                  </div>
                </div>
                <div>
                  <label className="text-[11px] text-[var(--text-secondary)]">Confirm Password</label>
                  <div className="mt-1">
                    <PasswordInput
                      required
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Repeat password"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-semibold text-sm disabled:opacity-50"
                >
                  {submitting ? 'Activating Account...' : 'Activate Account & Set Up 2FA →'}
                </button>
              </form>
            )}
          </>
        ) : null}
        <AuthCopyrightFooter />
      </div>
    </div>
  );
}

export default function GnvStaffAcceptInvitePage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--bg-app)]" />}>
      <GnvStaffAcceptInviteContent />
    </Suspense>
  );
}
