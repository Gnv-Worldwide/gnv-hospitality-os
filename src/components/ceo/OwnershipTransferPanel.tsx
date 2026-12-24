'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Eye, EyeOff, KeyRound, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react';
import type { WorkforceEmployeeRow } from '@/components/workforce/WorkforceManagementPanel';

interface OwnershipTransferRecord {
  id: string;
  status: string;
  reason: string;
  from_name?: string;
  to_name?: string;
  to_email?: string;
  expires_at: string;
  created_at: string;
  completed_at?: string | null;
}

export function OwnershipTransferPanel({
  employees,
  pendingTransfer,
  onCompleted,
}: {
  employees: WorkforceEmployeeRow[];
  pendingTransfer?: {
    id: string;
    target_name?: string;
    target_email?: string;
    reason?: string;
    expires_at?: string;
  } | null;
  onCompleted?: () => void;
}) {
  const [transfers, setTransfers] = useState<OwnershipTransferRecord[]>([]);
  const [targetEmployeeId, setTargetEmployeeId] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [reason, setReason] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [activeTransferId, setActiveTransferId] = useState(pendingTransfer?.id || '');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const eligibleSuccessors = employees.filter(
    (e) => e.status === 'active' && e.portal_type === 'staff' && e.role !== 'rider' && e.role !== 'ceo'
  );

  const loadHistory = useCallback(async () => {
    const res = await fetch('/api/ceo/ownership-transfer');
    if (res.ok) {
      const j = await res.json();
      setTransfers(j.transfers || []);
    }
  }, []);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    if (pendingTransfer?.id) setActiveTransferId(pendingTransfer.id);
  }, [pendingTransfer]);

  const handleInitiate = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    setBusy(true);
    try {
      const res = await fetch('/api/ceo/ownership-transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'initiate',
          targetEmployeeId,
          currentPassword,
          reason,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setStatusMsg({ tone: 'err', text: data.error || 'Could not initiate ownership transfer.' });
        return;
      }
      setActiveTransferId(String(data.transferId));
      setCurrentPassword('');
      setStatusMsg({
        tone: 'ok',
        text: `Ownership transfer verification code sent to your owner email for successor ${data.targetName}.`,
      });
      await loadHistory();
      onCompleted?.();
    } finally {
      setBusy(false);
    }
  };

  const handleComplete = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    setBusy(true);
    try {
      const res = await fetch('/api/ceo/ownership-transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'complete',
          transferId: activeTransferId,
          verificationCode,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setStatusMsg({ tone: 'err', text: data.error || 'Could not complete ownership transfer.' });
        return;
      }
      setStatusMsg({
        tone: 'ok',
        text: 'Business ownership transferred atomically. Sessions for both accounts were revoked for security; redirecting to login...',
      });
      setTimeout(() => {
        window.location.href = '/login';
      }, 1500);
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (!activeTransferId) return;
    setBusy(true);
    try {
      const res = await fetch('/api/ceo/ownership-transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel', transferId: activeTransferId }),
      });
      if (res.ok) {
        setActiveTransferId('');
        setVerificationCode('');
        setStatusMsg({ tone: 'ok', text: 'Pending ownership transfer cancelled cleanly.' });
        await loadHistory();
        onCompleted?.();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-2xl border border-amber-500/30 bg-[var(--bg-surface)] p-5 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold text-base flex items-center gap-2 text-amber-300">
            <ShieldAlert className="w-4 h-4" /> Business Ownership Transfer (CEO-Exclusive)
          </h3>
          <p className="text-xs text-[var(--text-secondary)] mt-1">
            Transfers verified Business Owner &amp; CEO authority atomically to an active employee after owner password
            and one-time code verification. All sessions for both accounts are revoked on completion.
          </p>
        </div>
      </div>

      {statusMsg && (
        <div
          className={`rounded-xl border px-3 py-2 text-xs ${
            statusMsg.tone === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
          }`}
        >
          {statusMsg.text}
        </div>
      )}

      {!activeTransferId ? (
        <form onSubmit={handleInitiate} className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <select
            required
            value={targetEmployeeId}
            onChange={(e) => setTargetEmployeeId(e.target.value)}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            <option value="">Select eligible active employee...</option>
            {eligibleSuccessors.map((emp) => (
              <option key={emp.id} value={emp.id}>
                {emp.full_name} ({emp.role} • {emp.email})
              </option>
            ))}
          </select>
          <div className="relative">
            <input
              required
              type={showPw ? 'text' : 'password'}
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              placeholder="Confirm current CEO password"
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
          <input
            required
            minLength={5}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Auditable reason for transfer"
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <div className="md:col-span-3 flex items-center justify-between gap-3">
            <span className="text-[11px] text-amber-200 flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5" /> Your current account will step down to Manager role on completion.
            </span>
            <button
              type="submit"
              disabled={busy}
              className="rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white px-4 py-2 font-semibold"
            >
              {busy ? 'Verifying...' : 'Step 1: Initiate Transfer'}
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={handleComplete} className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 space-y-3 text-xs">
          <div className="font-semibold text-amber-200 flex items-center gap-2">
            <KeyRound className="w-4 h-4" /> Pending Ownership Transfer Verification ({activeTransferId})
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              required
              value={verificationCode}
              onChange={(e) => setVerificationCode(e.target.value)}
              placeholder="Enter 6-digit verification code"
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
            />
            <button
              type="submit"
              disabled={busy}
              className="rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 font-semibold inline-flex items-center gap-1.5"
            >
              <ShieldCheck className="w-3.5 h-3.5" /> Complete Transfer
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleCancel}
              className="rounded-xl border border-rose-500/40 text-rose-300 px-3 py-2 inline-flex items-center gap-1"
            >
              <XCircle className="w-3.5 h-3.5" /> Cancel
            </button>
          </div>
        </form>
      )}

      {transfers.length > 0 && (
        <div className="pt-2 space-y-1.5 text-[11px]">
          <div className="font-semibold text-[var(--text-secondary)]">Transfer Audit History</div>
          {transfers.map((tr) => (
            <div key={tr.id} className="flex flex-wrap items-center justify-between border border-[var(--border-subtle)] rounded-xl px-3 py-2">
              <span>
                <strong>{tr.from_name}</strong> → <strong>{tr.to_name}</strong> ({tr.reason})
              </span>
              <span className="capitalize text-amber-300">{tr.status.replace('_', ' ')}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
