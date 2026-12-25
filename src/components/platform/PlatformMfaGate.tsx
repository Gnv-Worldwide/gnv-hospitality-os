'use client';

import React, { useEffect, useState } from 'react';
import { CheckCircle2, Copy, KeyRound, LifeBuoy, QrCode, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import QRCode from 'qrcode';
import { PasswordInput } from '@/components/ui/PasswordInput';

interface EnrollStartResult {
  ok: boolean;
  status: number;
  error?: string;
  otpauthUri?: string;
  base32Secret?: string;
  recoveryCodes?: string[];
}

// Deduplicate React StrictMode double-mounts so enroll_start only provisions one pending secret per token.
const enrollStartInFlight = new Map<string, Promise<EnrollStartResult>>();

function startEnrollmentOnce(enrollmentToken: string): Promise<EnrollStartResult> {
  const existing = enrollStartInFlight.get(enrollmentToken);
  if (existing) return existing;

  const reqPromise = fetch('/api/auth/platform-mfa', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'enroll_start',
      enrollmentToken,
    }),
  })
    .then(async (r) => {
      const j = await r.json();
      const result: EnrollStartResult = {
        ok: r.ok,
        status: r.status,
        error: typeof j.error === 'string' ? j.error : undefined,
        otpauthUri: j.otpauthUri ? String(j.otpauthUri) : undefined,
        base32Secret: j.base32Secret ? String(j.base32Secret) : undefined,
        recoveryCodes: Array.isArray(j.recoveryCodes) ? (j.recoveryCodes as string[]) : [],
      };
      if (!r.ok && enrollStartInFlight.get(enrollmentToken) === reqPromise) {
        enrollStartInFlight.delete(enrollmentToken);
      }
      return result;
    })
    .catch((err) => {
      if (enrollStartInFlight.get(enrollmentToken) === reqPromise) {
        enrollStartInFlight.delete(enrollmentToken);
      }
      throw err;
    })
    .finally(() => {
      setTimeout(() => {
        if (enrollStartInFlight.get(enrollmentToken) === reqPromise) {
          enrollStartInFlight.delete(enrollmentToken);
        }
      }, 15_000);
    });

  enrollStartInFlight.set(enrollmentToken, reqPromise);
  return reqPromise;
}

export type PlatformMfaPromptState =
  | {
      mode: 'enroll';
      enrollmentToken: string;
      email: string;
    }
  | {
      mode: 'challenge';
      challengeToken: string;
      email: string;
    }
  | {
      mode: 'recovery';
      email: string;
    };

export function PlatformMfaGate({
  prompt,
  onSuccess,
  onBackToLogin,
  onSwitchPrompt,
}: {
  prompt: PlatformMfaPromptState;
  onSuccess: (payload: {
    userId?: string | null;
    redirectTo?: string;
    requiresPasswordChange?: boolean;
  }) => void;
  onBackToLogin: () => void;
  onSwitchPrompt: (next: PlatformMfaPromptState) => void;
}) {
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [base32Secret, setBase32Secret] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [savedBackupCodes, setSavedBackupCodes] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const [recoveryCodeInput, setRecoveryCodeInput] = useState('');
  const [recPassword, setRecPassword] = useState('');
  const [recEmailOtp, setRecEmailOtp] = useState('');
  const [recBackupCode, setRecBackupCode] = useState('');
  const [recOtpSent, setRecOtpSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [copiedNotice, setCopiedNotice] = useState('');

  const enrollmentToken = prompt.mode === 'enroll' ? prompt.enrollmentToken : '';

  useEffect(() => {
    let active = true;
    if (!enrollmentToken) return;
    setError('');
    setLoading(true);
    startEnrollmentOnce(enrollmentToken)
      .then(async (j) => {
        if (!active) return;
        if (!j.ok) {
          setError(j.error || 'Could not initialize TOTP enrollment.');
          return;
        }
        setBase32Secret(j.base32Secret || '');
        setRecoveryCodes(j.recoveryCodes || []);
        if (j.otpauthUri) {
          const png = await QRCode.toDataURL(j.otpauthUri, { width: 200, margin: 1 });
          if (active) setQrDataUrl(png);
        }
      })
      .catch(() => active && setError('Network error initializing MFA setup.'))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [enrollmentToken]);

  const handleCopy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedNotice(`${label} copied`);
      setTimeout(() => setCopiedNotice(''), 2000);
    } catch {
      // clipboard unavailable
    }
  };

  const handleEnrollConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (prompt.mode !== 'enroll') return;
    if (!savedBackupCodes) {
      setError('Please confirm that you have safely stored your 10 backup recovery codes.');
      return;
    }
    setError('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/platform-mfa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'enroll_confirm',
          enrollmentToken: prompt.enrollmentToken,
          totpCode: totpCode.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || 'Invalid 6-digit authenticator code.');
        return;
      }
      onSuccess({
        userId: json.user?.id ? String(json.user.id) : null,
        redirectTo: json.redirectTo || json.authorizedPortal,
        requiresPasswordChange: Boolean(json.requiresPasswordChange),
      });
    } finally {
      setLoading(false);
    }
  };

  const handleChallengeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (prompt.mode !== 'challenge') return;
    setError('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/platform-mfa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'verify_login',
          challengeToken: prompt.challengeToken,
          ...(useRecoveryCode
            ? { recoveryCode: recoveryCodeInput.trim() }
            : { totpCode: totpCode.trim() }),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || 'MFA verification failed.');
        return;
      }
      onSuccess({
        userId: json.user?.id ? String(json.user.id) : null,
        redirectTo: json.redirectTo || json.authorizedPortal,
        requiresPasswordChange: Boolean(json.requiresPasswordChange),
      });
    } finally {
      setLoading(false);
    }
  };

  const handleRecoveryRequest = async () => {
    setError('');
    if (!recPassword) {
      setError('Enter your account password to request an MFA recovery verification email.');
      return;
    }
    setLoading(true);
    try {
      const res = await fetch('/api/auth/platform-mfa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'mfa_recovery_request',
          email: prompt.email,
          password: recPassword,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || 'Could not issue recovery code.');
        return;
      }
      setRecOtpSent(true);
    } finally {
      setLoading(false);
    }
  };

  const handleRecoveryConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/platform-mfa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'mfa_recovery_confirm',
          email: prompt.email,
          password: recPassword,
          emailOtpCode: recEmailOtp.trim(),
          recoveryCode: recBackupCode.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || 'MFA recovery verification failed.');
        return;
      }
      onSwitchPrompt({
        mode: 'enroll',
        enrollmentToken: String(json.enrollmentToken),
        email: prompt.email,
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 flex items-start gap-2.5">
        <ShieldCheck className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
        <div>
          <div className="font-bold text-sky-200">
            {prompt.mode === 'enroll'
              ? 'Mandatory 2FA Authenticator Enrollment'
              : prompt.mode === 'recovery'
              ? 'GNV Platform MFA Account Recovery'
              : 'Two-Factor Verification Required'}
          </div>
          <div className="text-[11px] text-[var(--text-secondary)]">
            Account: <span className="font-mono">{prompt.email}</span>
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-rose-300 flex items-start gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {copiedNotice && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-emerald-300">
          {copiedNotice}
        </div>
      )}

      {prompt.mode === 'enroll' && (
        <form onSubmit={handleEnrollConfirm} className="space-y-4">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-4 flex flex-col items-center gap-3">
            {qrDataUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={qrDataUrl} alt="Authenticator QR Code" className="w-44 h-44 rounded-xl bg-white p-2" />
            ) : (
              <div className="w-44 h-44 rounded-xl border border-dashed border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-secondary)]">
                <QrCode className="w-8 h-8 animate-pulse" />
              </div>
            )}
            <div className="w-full space-y-1">
              <div className="text-[11px] text-[var(--text-secondary)]">Manual Entry Secret (Google Authenticator / Authy):</div>
              <div className="flex items-center gap-2">
                <code className="flex-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 font-mono text-[11px] break-all">
                  {base32Secret || 'Generating...'}
                </code>
                {base32Secret && (
                  <button
                    type="button"
                    onClick={() => handleCopy(base32Secret, 'Secret key')}
                    className="rounded-lg border border-[var(--border-subtle)] p-2 hover:border-sky-400"
                    title="Copy secret"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {recoveryCodes.length > 0 && (
            <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-3.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-bold text-amber-300">Single-Use Backup Recovery Codes</span>
                <button
                  type="button"
                  onClick={() => handleCopy(recoveryCodes.join('\n'), 'Recovery codes')}
                  className="inline-flex items-center gap-1 text-[11px] text-amber-200 hover:underline"
                >
                  <Copy className="w-3 h-3" /> Copy All
                </button>
              </div>
              <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px] text-amber-100">
                {recoveryCodes.map((c) => (
                  <div key={c} className="rounded bg-black/25 px-2 py-1 text-center">
                    {c}
                  </div>
                ))}
              </div>
              <label className="flex items-center gap-2 pt-1 text-[11px] cursor-pointer">
                <input
                  type="checkbox"
                  checked={savedBackupCodes}
                  onChange={(e) => setSavedBackupCodes(e.target.checked)}
                />
                <span>I have securely stored these recovery codes offline.</span>
              </label>
            </div>
          )}

          <div>
            <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
              Enter 6-Digit Authenticator Code to Activate
            </label>
            <input
              type="text"
              inputMode="numeric"
              maxLength={8}
              required
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              placeholder="123456"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 text-center font-mono text-base tracking-[0.25em]"
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-semibold text-sm flex items-center justify-center gap-2 disabled:opacity-50"
          >
            <CheckCircle2 className="w-4 h-4" />
            {loading ? 'Activating 2FA...' : 'Confirm & Enter Portal'}
          </button>
        </form>
      )}

      {prompt.mode === 'challenge' && (
        <form onSubmit={handleChallengeSubmit} className="space-y-4">
          {!useRecoveryCode ? (
            <div>
              <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
                6-Digit Authenticator App Code
              </label>
              <input
                type="text"
                inputMode="numeric"
                maxLength={8}
                required
                autoFocus
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value)}
                placeholder="000000"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 text-center font-mono text-base tracking-[0.25em]"
              />
            </div>
          ) : (
            <div>
              <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
                Single-Use Backup Recovery Code
              </label>
              <input
                type="text"
                required
                autoFocus
                value={recoveryCodeInput}
                onChange={(e) => setRecoveryCodeInput(e.target.value)}
                placeholder="XXXX-XXXX"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 text-center font-mono text-sm uppercase"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-semibold text-sm disabled:opacity-50"
          >
            {loading ? 'Verifying...' : 'Verify Identity & Continue'}
          </button>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <button
              type="button"
              onClick={() => {
                setUseRecoveryCode((v) => !v);
                setError('');
              }}
              className="text-sky-400 hover:underline inline-flex items-center gap-1"
            >
              <KeyRound className="w-3 h-3" />
              {useRecoveryCode ? 'Use authenticator code instead' : 'Use backup recovery code'}
            </button>
            <button
              type="button"
              onClick={() => onSwitchPrompt({ mode: 'recovery', email: prompt.email })}
              className="text-amber-300 hover:underline inline-flex items-center gap-1"
            >
              <LifeBuoy className="w-3 h-3" /> Lost device? Recover MFA
            </button>
          </div>
        </form>
      )}

      {prompt.mode === 'recovery' && (
        <form onSubmit={handleRecoveryConfirm} className="space-y-3">
          <p className="text-[11px] text-[var(--text-secondary)]">
            Recovering MFA requires your password, a 6-digit verification code sent to your registered email, and an unused backup recovery code. Root Admin assistance is required if all backup codes are lost.
          </p>
          <div>
            <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Password</label>
            <PasswordInput
              required
              value={recPassword}
              onChange={(e) => setRecPassword(e.target.value)}
              placeholder="Current password"
            />
          </div>
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Email 6-Digit OTP</label>
              <input
                type="text"
                inputMode="numeric"
                required
                value={recEmailOtp}
                onChange={(e) => setRecEmailOtp(e.target.value)}
                placeholder="6-digit email OTP"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
              />
            </div>
            <button
              type="button"
              onClick={handleRecoveryRequest}
              disabled={loading}
              className="rounded-xl border border-sky-500/40 bg-sky-500/15 text-sky-200 px-3 py-2 font-semibold whitespace-nowrap hover:bg-sky-500/25"
            >
              <RefreshCw className="w-3 h-3 inline mr-1" />
              {recOtpSent ? 'Resend OTP' : 'Send Email OTP'}
            </button>
          </div>
          <div>
            <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Backup Recovery Code</label>
            <input
              type="text"
              required
              value={recBackupCode}
              onChange={(e) => setRecBackupCode(e.target.value)}
              placeholder="XXXX-XXXX"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono uppercase"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl bg-amber-600 hover:bg-amber-500 text-white py-2.5 font-semibold text-sm disabled:opacity-50"
          >
            {loading ? 'Resetting Authenticator...' : 'Verify & Re-Enroll Authenticator'}
          </button>
        </form>
      )}

      <div className="pt-2 border-t border-[var(--border-subtle)] text-center">
        <button type="button" onClick={onBackToLogin} className="text-[11px] text-[var(--text-secondary)] hover:underline">
          ← Use a different account
        </button>
      </div>
    </div>
  );
}
