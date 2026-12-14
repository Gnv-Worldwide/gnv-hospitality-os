'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

export function LossPreventionPanel({ currency, branchId = '' }: { currency: string; branchId?: string }) {
  const [alerts, setAlerts] = useState<Array<Record<string, unknown>>>([]);
  const [auditLogs, setAuditLogs] = useState<Array<Record<string, unknown>>>([]);
  const [tab, setTab] = useState<'alerts' | 'audit'>('alerts');

  const loadData = useCallback(async () => {
    try {
      const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
      const res = await fetch(`/api/manager/loss-prevention${qs}`);
      if (!res.ok) return;
      const json = await res.json();
      setAlerts(json.alerts || []);
      setAuditLogs(json.auditLogs || []);
    } catch {
      // ignore transient network errors
    }
  }, [branchId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const updateInvestigation = async (alertId: string, investigationStatus: string) => {
    const notes = window.prompt('Add review/resolution note:') || '';
    try {
      await fetch('/api/manager/loss-prevention', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId, investigationStatus, resolutionNotes: notes }),
      });
      loadData();
    } catch {
      // ignore
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setTab('alerts')}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border ${
              tab === 'alerts' ? 'bg-rose-500/15 text-rose-400 border-rose-500/40' : 'border-[var(--border-subtle)]'
            }`}
          >
            Alert Centre ({alerts.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('audit')}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border ${
              tab === 'audit' ? 'bg-sky-500/15 text-sky-400 border-sky-500/40' : 'border-[var(--border-subtle)]'
            }`}
          >
            Immutable Audit Trail ({auditLogs.length})
          </button>
        </div>
        <div className="text-[11px] text-[var(--text-secondary)]">
          Evidence-based operational anomaly flagging for management review (non-accusatory).
        </div>
      </div>

      {tab === 'alerts' ? (
        alerts.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-secondary)]">
            No loss prevention anomalies detected.
          </div>
        ) : (
          <div className="space-y-3">
            {alerts.map((a) => {
              const risk = String(a.risk_level);
              const badgeCls =
                risk === 'critical'
                  ? 'bg-rose-600/20 text-rose-400 border-rose-500/40'
                  : risk === 'high'
                  ? 'bg-amber-500/20 text-amber-400 border-amber-500/40'
                  : risk === 'medium'
                  ? 'bg-sky-500/15 text-sky-400 border-sky-500/40'
                  : 'bg-slate-500/15 text-slate-300 border-slate-500/40';
              return (
                <div key={String(a.id)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ShieldAlert className="w-4 h-4 text-rose-400" />
                      <span className={`px-2 py-0.5 rounded-full border text-[10px] font-bold uppercase ${badgeCls}`}>
                        {risk}
                      </span>
                      <span className="font-bold uppercase">{String(a.alert_type).replace(/_/g, ' ')}</span>
                    </div>
                    <span className="text-[var(--text-secondary)]">{new Date(String(a.created_at)).toLocaleString()}</span>
                  </div>
                  <p className="text-sm text-[var(--text-primary)]">{String(a.explanation)}</p>
                  <div className="flex flex-wrap gap-4 text-[11px] text-[var(--text-secondary)]">
                    <span>Dept: <strong>{String(a.department_name || 'N/A')}</strong></span>
                    <span>Employee: <strong>{String(a.employee_name || 'System')}</strong></span>
                    {Number(a.expected_value) !== 0 && (
                      <span>Expected: <strong>{formatMoney(Number(a.expected_value), currency)}</strong></span>
                    )}
                    {Number(a.difference) !== 0 && (
                      <span>Variance: <strong className="text-rose-400">{String(a.difference)}</strong></span>
                    )}
                    <span>Status: <strong className="uppercase">{String(a.investigation_status)}</strong></span>
                  </div>
                  <div className="flex gap-2 pt-1">
                    {['investigating', 'resolved', 'dismissed'].map((st) => (
                      <button
                        key={st}
                        type="button"
                        onClick={() => updateInvestigation(String(a.id), st)}
                        className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] capitalize"
                      >
                        Mark {st}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
              <tr>
                <th className="py-2 pr-3">Timestamp</th>
                <th className="py-2 pr-3">Actor</th>
                <th className="py-2 pr-3">Action</th>
                <th className="py-2 pr-3">Entity</th>
                <th className="py-2">New / Previous Snapshot</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {auditLogs.map((l) => (
                <tr key={String(l.id)}>
                  <td className="py-2 pr-3 whitespace-nowrap text-[var(--text-secondary)]">
                    {new Date(String(l.created_at)).toLocaleString()}
                  </td>
                  <td className="py-2 pr-3 font-medium">{String(l.actor_name)}</td>
                  <td className="py-2 pr-3 font-mono text-sky-400">{String(l.action)}</td>
                  <td className="py-2 pr-3">{String(l.entity_type)} ({String(l.entity_id).slice(0, 14)})</td>
                  <td className="py-2 font-mono text-[10px] text-[var(--text-secondary)] max-w-md truncate">
                    {String(l.new_value_json || l.previous_value_json || '—')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
