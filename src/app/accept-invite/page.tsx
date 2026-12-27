'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Eye, EyeOff, ShieldCheck } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';

function AcceptInviteContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get('token') || '';

  const [invite, setInvite] = useState<{
    email: string;
    fullName: string;
    role: string;
    status: string;
    businessName: string;
    branchName: string;
    departmentName: string | null;
  } | null>(null);
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    if (!token) {
      setError('Missing invitation token.');
      setLoading(false);
      return;
    }
    fetch(`/api/auth/accept-invite?token=${encodeURIComponent(token)}`)
      .then(async (r) => {
        const j = await r.json();
        if (!active) return;
        if (!r.ok) {
          setError(j.error || 'Invitation could not be loaded.');
          return;
        }
        setInvite(j.invitation);
        setFullName(j.invitation?.fullName || '');
      })
      .catch(() => active && setError('Network error loading invitation.'))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [token]);

  const handleAccept = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/accept-invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password, fullName, phone }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not activate invitation.');
        return;
      }
      router.push(data.redirectTo || '/staff');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-7 space-y-5 shadow-2xl">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>
        {loading ? (
          <div className="py-8 text-center text-xs text-[var(--text-secondary)]">Verifying invitation...</div>
        ) : error && !invite ? (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 text-xs text-rose-300">
            {error}
          </div>
        ) : invite ? (
          <>
            <div className="space-y-1.5">
              <div className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/15 border border-sky-500/30 px-3 py-1 text-[11px] text-sky-300 font-semibold">
                <ShieldCheck className="w-3.5 h-3.5" /> Employee Workspace Activation
              </div>
              <h1 className="text-xl font-bold">{invite.businessName}</h1>
              <p className="text-xs text-[var(--text-secondary)]">
                Role: <strong className="capitalize">{invite.role.replace(/_/g, ' ')}</strong> • Branch:{' '}
                <strong>{invite.branchName}</strong>
                {invite.departmentName ? ` (${invite.departmentName})` : ''}
              </p>
            </div>

            {invite.status !== 'pending' ? (
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-amber-200">
                This invitation is currently <strong>{invite.status}</strong> and cannot be activated.
              </div>
            ) : (
              <form onSubmit={handleAccept} className="space-y-3 text-xs">
                {error && (
                  <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-rose-300">{error}</div>
                )}
                <div>
                  <label className="block text-[var(--text-secondary)] mb-1">Work Email</label>
                  <input
                    disabled
                    value={invite.email}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 opacity-70"
                  />
                </div>
                <div>
                  <label className="block text-[var(--text-secondary)] mb-1">Full Name</label>
                  <input
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-[var(--text-secondary)] mb-1">Phone Number</label>
                  <input
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="+234..."
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-[var(--text-secondary)] mb-1">Create Password (6–128 chars)</label>
                  <div className="relative">
                    <input
                      required
                      minLength={6}
                      type={showPw ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 pr-9"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPw((v) => !v)}
                      aria-label={showPw ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-2.5 text-[var(--text-secondary)]"
                    >
                      {showPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-semibold"
                >
                  {submitting ? 'Activating Account...' : 'Activate Account & Sign In'}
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

export default function AcceptInvitePage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--bg-app)]" />}>
      <AcceptInviteContent />
    </Suspense>
  );
}
