'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ClipboardList, Shield, ShieldAlert, Users } from 'lucide-react';

export function SecurityOperationsPanel({ branchId }: { branchId: string }) {
  const [logs, setLogs] = useState<Array<Record<string, unknown>>>([]);
  const [guests, setGuests] = useState<Array<Record<string, unknown>>>([]);
  const [alerts, setAlerts] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [msg, setMsg] = useState('');
  const [form, setForm] = useState({
    logType: 'gate_entry',
    severity: 'low',
    subjectName: '',
    referenceCode: '',
    notes: '',
  });

  const loadSecurity = useCallback(async () => {
    setLoading(true);
    try {
      const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
      const res = await fetch(`/api/staff/security${qs}`);
      if (res.ok) {
        const j = await res.json();
        setLogs(j.logs || []);
        setGuests(j.checkedInGuests || []);
        setAlerts(j.alerts || []);
      }
    } finally {
      setLoading(false);
    }
  }, [branchId]);

  useEffect(() => {
    loadSecurity();
  }, [loadSecurity]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    setSubmitting(true);
    try {
      const res = await fetch('/api/staff/security', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branchId, ...form }),
      });
      const j = await res.json();
      if (!res.ok) {
        setMsg(j.error || 'Could not record security entry.');
        return;
      }
      setForm({ logType: 'gate_entry', severity: 'low', subjectName: '', referenceCode: '', notes: '' });
      setMsg('Security log entry recorded.');
      await loadSecurity();
    } finally {
      setSubmitting(false);
    }
  };

  const handleResolve = async (id: string) => {
    await fetch('/api/staff/security', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, status: 'resolved' }),
    });
    await loadSecurity();
  };

  return (
    <div className="space-y-6">
      {msg && (
        <div className="rounded-xl border border-sky-500/40 bg-sky-500/10 px-4 py-2.5 text-xs text-sky-200">
          {msg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <form
          onSubmit={handleSubmit}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs"
        >
          <h3 className="font-semibold text-base flex items-center gap-2">
            <Shield className="w-4 h-4 text-sky-400" /> Record Gate, Patrol or Security Incident
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <select
              value={form.logType}
              onChange={(e) => setForm({ ...form, logType: e.target.value })}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="gate_entry">Gate / Vehicle Entry</option>
              <option value="visitor_check">Visitor Check</option>
              <option value="patrol">Perimeter Patrol</option>
              <option value="incident">Security Incident</option>
              <option value="handover">Shift Handover Note</option>
            </select>
            <select
              value={form.severity}
              onChange={(e) => setForm({ ...form, severity: e.target.value })}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="low">Low Severity</option>
              <option value="medium">Medium Severity</option>
              <option value="high">High Severity</option>
              <option value="critical">Critical Severity</option>
            </select>
            <input
              value={form.subjectName}
              onChange={(e) => setForm({ ...form, subjectName: e.target.value })}
              placeholder="Visitor / Guest / Vehicle Plate"
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              value={form.referenceCode}
              onChange={(e) => setForm({ ...form, referenceCode: e.target.value })}
              placeholder="Pass / Tag / Room Ref"
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>
          <textarea
            required
            rows={3}
            value={form.notes}
            onChange={(e) => setForm({ ...form, notes: e.target.value })}
            placeholder="Describe gate log details, patrol findings, or incident summary..."
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <button
            type="submit"
            disabled={submitting}
            className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2 font-semibold"
          >
            {submitting ? 'Saving...' : 'Log Security Entry'}
          </button>
        </form>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
          <h3 className="font-semibold text-base flex items-center gap-2">
            <Users className="w-4 h-4 text-emerald-400" /> Active &amp; Expected Guests ({guests.length})
          </h3>
          <div className="space-y-2 max-h-60 overflow-y-auto">
            {loading ? (
              <div className="text-[var(--text-secondary)]">Loading roster...</div>
            ) : guests.length === 0 ? (
              <div className="text-[var(--text-secondary)]">No confirmed or checked-in reservations for this branch.</div>
            ) : (
              guests.map((g) => (
                <div
                  key={String(g.id)}
                  className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] px-3 py-2"
                >
                  <div>
                    <div className="font-semibold">{String(g.guest_name || 'Guest')}</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Room {String(g.room_number || 'Unassigned')} • {String(g.reservation_ref)}
                    </div>
                  </div>
                  <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 capitalize">
                    {String(g.status)}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
        <h3 className="font-semibold text-base flex items-center gap-2">
          <ClipboardList className="w-4 h-4 text-sky-400" /> Branch Security Activity Log ({logs.length})
        </h3>
        <div className="space-y-2 max-h-72 overflow-y-auto">
          {logs.map((l) => (
            <div
              key={String(l.id)}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] p-3"
            >
              <div>
                <div className="font-semibold flex items-center gap-2">
                  <span className="uppercase text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300">
                    {String(l.log_type).replace('_', ' ')}
                  </span>
                  <span>{String(l.subject_name || 'General Patrol')}</span>
                  {l.reference_code ? (
                    <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                      [{String(l.reference_code)}]
                    </span>
                  ) : null}
                </div>
                <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">
                  {String(l.notes)} • Officer: {String(l.officer_name)}
                </div>
              </div>
              {String(l.status) === 'open' ? (
                <button
                  type="button"
                  onClick={() => handleResolve(String(l.id))}
                  className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-semibold inline-flex items-center gap-1"
                >
                  <CheckCircle2 className="w-3 h-3" /> Resolve
                </button>
              ) : (
                <span className="text-emerald-400 text-[11px]">Resolved</span>
              )}
            </div>
          ))}
        </div>
      </div>

      {alerts.length > 0 && (
        <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-5 space-y-2 text-xs">
          <h3 className="font-semibold text-sm flex items-center gap-2 text-amber-300">
            <ShieldAlert className="w-4 h-4" /> Branch Security &amp; Access Alerts ({alerts.length})
          </h3>
          {alerts.map((a) => (
            <div key={String(a.id)} className="rounded-xl border border-[var(--border-subtle)] px-3 py-2">
              <span className="font-semibold uppercase text-[10px] text-amber-300 mr-2">
                {String(a.risk_level)}
              </span>
              <span>{String(a.explanation)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
