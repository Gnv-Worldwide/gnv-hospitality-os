'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Bell, BellOff, Clock, CheckCircle2, Volume2, VolumeX, X, XCircle } from 'lucide-react';

export interface StaffNotificationPrefs {
  inAppEnabled: boolean;
  soundEnabled: boolean;
  pushEnabled: boolean;
  emailEnabled: boolean;
  mutedCategories: string[];
}

export function playOrderChime(): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const playTone = (freq: number, start: number, duration: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.12, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + duration);
    };
    playTone(659.25, now, 0.18);
    playTone(880, now + 0.16, 0.25);
  } catch {
    // Ignore autoplay blocks prior to user interaction
  }
}

export function NotificationPrefsBar({
  pendingNewCount,
  prefs,
  onSaved,
}: {
  pendingNewCount: number;
  prefs: StaffNotificationPrefs;
  onSaved: (next: StaffNotificationPrefs) => void;
}) {
  const prevCountRef = useRef<number | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (prevCountRef.current !== null && pendingNewCount > prevCountRef.current && prefs.soundEnabled) {
      playOrderChime();
      if (prefs.pushEnabled && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          new Notification('New Department Order Received', {
            body: `You have ${pendingNewCount} unconfirmed order(s) waiting acceptance.`,
          });
        } catch {
          // Ignore environments without Notification constructor support
        }
      }
    }
    prevCountRef.current = pendingNewCount;
  }, [pendingNewCount, prefs.soundEnabled, prefs.pushEnabled]);

  const updatePref = async (patch: Partial<StaffNotificationPrefs>) => {
    setSaving(true);
    try {
      let pushEnabled = patch.pushEnabled ?? prefs.pushEnabled;
      if (patch.pushEnabled === true && typeof Notification !== 'undefined' && Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') pushEnabled = false;
      }
      const res = await fetch('/api/staff/notification-preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...patch, pushEnabled }),
      });
      if (res.ok) {
        const json = await res.json();
        onSaved(json.preferences);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2 text-[11px]">
      {pendingNewCount > 0 && (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/20 border border-amber-500/40 px-2.5 py-1 font-bold text-amber-300 animate-pulse">
          <Bell className="w-3.5 h-3.5" /> {pendingNewCount} Awaiting Acceptance
        </span>
      )}
      <button
        type="button"
        disabled={saving}
        onClick={() => updatePref({ soundEnabled: !prefs.soundEnabled })}
        className={`inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 font-medium transition ${
          prefs.soundEnabled
            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
        }`}
      >
        {prefs.soundEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
        Sound: {prefs.soundEnabled ? 'On' : 'Muted'}
      </button>
      <button
        type="button"
        disabled={saving}
        onClick={() => updatePref({ pushEnabled: !prefs.pushEnabled })}
        className={`inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 font-medium transition ${
          prefs.pushEnabled
            ? 'border-sky-500/40 bg-sky-500/10 text-sky-300'
            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
        }`}
      >
        {prefs.pushEnabled ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
        Browser Alerts: {prefs.pushEnabled ? 'On' : 'Off'}
      </button>
    </div>
  );
}

export function DepartmentOrderRespondModal({
  mode,
  orderRef,
  customerName,
  defaultMinutes,
  onClose,
  onSubmit,
}: {
  mode: 'accept' | 'reject' | 'request_more_time';
  orderRef: string;
  customerName: string;
  defaultMinutes: number;
  onClose: () => void;
  onSubmit: (payload: { estimatedPrepMinutes?: number; reason?: string }) => Promise<void>;
}) {
  const [minutes, setMinutes] = useState<string>(String(Math.max(5, defaultMinutes || 20)));
  const [reason, setReason] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    if (mode !== 'reject') {
      const m = Number(minutes);
      if (!Number.isFinite(m) || m < 1 || m > 360) {
        setErr('Enter preparation time between 1 and 360 minutes.');
        return;
      }
    }
    if ((mode === 'reject' || mode === 'request_more_time') && !reason.trim()) {
      setErr('Please enter a clear reason for the customer and management.');
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit({
        estimatedPrepMinutes: mode === 'reject' ? undefined : Number(minutes),
        reason: reason.trim() || undefined,
      });
      onClose();
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'Failed to update order');
    } finally {
      setSubmitting(false);
    }
  };

  const quickMinutes = [10, 15, 20, 30, 45, 60];
  const rejectReasons = [
    'Item temporarily out of stock',
    'Kitchen/Bar overwhelmed — unable to meet prep window',
    'Equipment maintenance / power interruption',
    'Missing required delivery or special request info',
  ];
  const delayReasons = [
    'High order volume in queue',
    'Fresh batch currently cooking',
    'Additional grill/oven preparation needed',
  ];

  const estReadyPreview = (() => {
    const m = Number(minutes);
    if (!Number.isFinite(m) || m < 1) return '';
    return new Date(Date.now() + m * 60_000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  })();

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4">
      <form
        onSubmit={submit}
        className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs shadow-2xl"
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold flex items-center gap-2">
              {mode === 'accept' && <CheckCircle2 className="w-4 h-4 text-emerald-400" />}
              {mode === 'reject' && <XCircle className="w-4 h-4 text-rose-400" />}
              {mode === 'request_more_time' && <Clock className="w-4 h-4 text-amber-400" />}
              {mode === 'accept'
                ? `Accept Order ${orderRef}`
                : mode === 'reject'
                  ? `Reject Order ${orderRef}`
                  : `Request More Time — ${orderRef}`}
            </h3>
            <p className="text-[11px] text-[var(--text-secondary)] mt-0.5">
              Customer: <strong>{customerName || 'Guest'}</strong>
            </p>
          </div>
          <button type="button" onClick={onClose} className="p-1 rounded-lg hover:bg-[var(--bg-elevated)]">
            <X className="w-4 h-4" />
          </button>
        </div>

        {err && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">
            {err}
          </div>
        )}

        {mode !== 'reject' && (
          <div className="space-y-2">
            <label className="block font-semibold text-[var(--text-secondary)]">
              Estimated Preparation Time (Minutes) *
            </label>
            <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5">
              {quickMinutes.map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => setMinutes(String(q))}
                  className={`py-2 rounded-xl border font-bold tabular-nums transition ${
                    Number(minutes) === q
                      ? 'border-emerald-500 bg-emerald-500/20 text-emerald-300'
                      : 'border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)]'
                  }`}
                >
                  {q}m
                </button>
              ))}
            </div>
            <input
              type="number"
              min={1}
              max={360}
              required
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 text-sm font-bold tabular-nums"
            />
            {estReadyPreview && (
              <div className="text-[11px] text-emerald-400">
                Customer will see estimated ready time around <strong>{estReadyPreview}</strong>
              </div>
            )}
          </div>
        )}

        {(mode === 'reject' || mode === 'request_more_time') && (
          <div className="space-y-2">
            <label className="block font-semibold text-[var(--text-secondary)]">
              {mode === 'reject' ? 'Rejection Reason (Required) *' : 'Delay Reason (Required) *'}
            </label>
            <div className="flex flex-wrap gap-1.5">
              {(mode === 'reject' ? rejectReasons : delayReasons).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setReason(preset)}
                  className="rounded-full border border-[var(--border-subtle)] px-2.5 py-1 text-[10px] hover:border-sky-500 text-left"
                >
                  {preset}
                </button>
              ))}
            </div>
            <textarea
              required
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={
                mode === 'reject'
                  ? 'Explain clearly why the department cannot fulfill this order...'
                  : 'Explain why extra preparation time is needed...'
              }
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>
        )}

        <div className="flex gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded-xl border border-[var(--border-subtle)] py-2.5 font-semibold"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            className={`flex-1 rounded-xl py-2.5 font-bold text-white disabled:opacity-50 ${
              mode === 'reject'
                ? 'bg-rose-600 hover:bg-rose-500'
                : mode === 'request_more_time'
                  ? 'bg-amber-600 hover:bg-amber-500'
                  : 'bg-emerald-600 hover:bg-emerald-500'
            }`}
          >
            {submitting
              ? 'Saving...'
              : mode === 'accept'
                ? 'Confirm & Start ETA'
                : mode === 'reject'
                  ? 'Reject & Notify'
                  : 'Update Customer ETA'}
          </button>
        </div>
      </form>
    </div>
  );
}
