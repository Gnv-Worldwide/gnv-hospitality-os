'use client';

import React, { useState } from 'react';
import Link from 'next/link';

export default function ForgotPasswordPage() {
  const [step, setStep] = useState<'request' | 'confirm'>('request');
  const [email, setEmail] = useState('');
  const [token, setToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [devToken, setDevToken] = useState('');

  const handleRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    const res = await fetch('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'request', email }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error || 'Request failed');
      return;
    }
    setMessage(data.message);
    if (data.devPreviewToken) {
      setDevToken(data.devPreviewToken);
      setToken(data.devPreviewToken);
    }
    setStep('confirm');
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    const res = await fetch('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, newPassword }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error || 'Reset failed');
      return;
    }
    setMessage(data.message);
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-7 space-y-5 shadow-2xl">
        <div>
          <Link href="/login" className="text-xs font-semibold text-sky-400 hover:underline">
            ← Back to Sign In
          </Link>
          <h1 className="text-2xl font-bold pt-1">Reset Password</h1>
        </div>

        {error && <div className="rounded-xl bg-rose-500/10 border border-rose-500/40 p-3 text-xs text-rose-400">{error}</div>}
        {message && (
          <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/40 p-3 text-xs text-emerald-400 space-y-1">
            <div>{message}</div>
            {devToken && <div className="font-mono text-[10px] break-all">Dev Token: {devToken}</div>}
          </div>
        )}

        {step === 'request' ? (
          <form onSubmit={handleRequest} className="space-y-4 text-sm">
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Account Email</label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
              />
            </div>
            <button type="submit" className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-semibold">
              Generate Reset Token
            </button>
          </form>
        ) : (
          <form onSubmit={handleConfirm} className="space-y-4 text-sm">
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Reset Token</label>
              <input
                type="text"
                required
                value={token}
                onChange={(e) => setToken(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">New Password (min 6 chars)</label>
              <input
                type="password"
                required
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
              />
            </div>
            <button type="submit" className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-semibold">
              Set New Password
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
