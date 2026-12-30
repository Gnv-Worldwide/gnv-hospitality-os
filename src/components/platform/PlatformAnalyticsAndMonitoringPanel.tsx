'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  RefreshCw,
  Server,
  ShieldAlert,
} from 'lucide-react';

interface PanelProps {
  mode: 'analytics' | 'monitoring';
  canManageMonitoring?: boolean;
  onNotify?: (msg: string, isError?: boolean) => void;
}

export function PlatformAnalyticsAndMonitoringPanel({
  mode,
  canManageMonitoring = false,
  onNotify,
}: PanelProps) {
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  // Incident & alert forms
  const [incForm, setIncForm] = useState({
    category: 'api',
    severity: 'sev3_medium',
    title: '',
    description: '',
    assignedTeam: 'technical_support',
  });
  const [incSummary, setIncSummary] = useState<Record<string, string>>({});
  const [alertNotes, setAlertNotes] = useState<Record<string, string>>({});

  const notify = (msg: string, isErr = false) => {
    if (onNotify) onNotify(msg, isErr);
  };

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const endpoint = mode === 'analytics' ? '/api/super-admin/analytics' : '/api/super-admin/monitoring';
      const res = await fetch(endpoint, { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || `Failed to load ${mode} data.`, true);
        return;
      }
      setData(json);
    } finally {
      setLoading(false);
    }
  }, [mode]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const postMonitoringAction = async (payload: Record<string, unknown>, successMsg: string) => {
    setBusy(true);
    try {
      const res = await fetch('/api/super-admin/monitoring', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || 'Monitoring operation failed.', true);
        return false;
      }
      notify(successMsg);
      await loadData();
      return true;
    } finally {
      setBusy(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-xs text-[var(--text-secondary)]">
        Loading {mode === 'analytics' ? 'Business Performance Analytics' : 'Sanitized Platform Health & Monitoring'}...
      </div>
    );
  }

  if (mode === 'analytics') {
    const ov = (data?.overview || {}) as Record<string, number | null>;
    const categories = (data?.businessesByCategory || []) as Array<Record<string, unknown>>;
    const adoption = (data?.featureAdoption || {}) as Record<string, number>;
    const branches = (data?.branchPerformance || []) as Array<Record<string, unknown>>;

    return (
      <div className="space-y-5 text-xs">
        <div className="rounded-2xl border border-sky-500/30 bg-[var(--bg-surface)] p-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-bold flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-sky-400" /> Platform Business Performance Analytics
            </h3>
            <p className="text-[11px] text-[var(--text-secondary)]">{String(data?.availabilityNote || '')}</p>
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={loadData} className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 inline-flex items-center gap-1">
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
            <a href="/api/super-admin/analytics?format=csv" className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 inline-flex items-center gap-1">
              <Download className="w-3.5 h-3.5" /> CSV
            </a>
            <a href="/api/super-admin/analytics?format=xlsx" className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 px-3 py-1.5 inline-flex items-center gap-1">
              <FileSpreadsheet className="w-3.5 h-3.5" /> Excel (.xlsx)
            </a>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2.5">
          {[
            ['Total Businesses', ov.totalBusinesses],
            ['Active Businesses', ov.activeBusinesses],
            ['Pending Verification', ov.pendingVerification],
            ['Suspended', ov.suspendedBusinesses],
            ['Archived', ov.archivedBusinesses],
            ['New (30d)', ov.newRegistrations30d],
            ['Total Branches', ov.totalBranches],
            ['Active Branches', ov.activeBranches],
            ['Activation Rate', ov.businessActivationRatePct === null ? 'Unavailable' : `${ov.businessActivationRatePct}%`],
            ['Sub Conversion', ov.subscriptionConversionRatePct === null ? 'Unavailable' : `${ov.subscriptionConversionRatePct}%`],
            ['Trial Conversion', ov.trialToPaidConversionPct === null ? 'Unavailable' : `${ov.trialToPaidConversionPct}%`],
            ['Churn Rate', ov.subscriptionChurnRatePct === null ? 'Unavailable' : `${ov.subscriptionChurnRatePct}%`],
          ].map(([label, val]) => (
            <div key={String(label)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] text-[var(--text-secondary)]">{String(label)}</div>
              <div className="text-base font-extrabold tabular-nums mt-0.5">{String(val ?? '—')}</div>
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
            <h4 className="font-bold text-sm">Businesses by Category</h4>
            {categories.map((c) => (
              <div key={String(c.category)} className="flex justify-between rounded-lg bg-[var(--bg-app)] px-3 py-2">
                <span>
                  {String(c.category)} ({Number(c.active_count || 0)} active / {Number(c.verified_count || 0)} verified)
                </span>
                <strong className="tabular-nums">{Number(c.total_count || 0)}</strong>
              </div>
            ))}
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
            <h4 className="font-bold text-sm">Platform Module &amp; Feature Adoption (Base: {adoption.baseActiveBusinesses || 0})</h4>
            <div className="grid grid-cols-2 gap-2">
              {[
                ['POS Orders', adoption.posOrders || 0],
                ['Hotel Rooms', adoption.hotelRooms || 0],
                ['Reservations / Bookings', adoption.bookings || 0],
                ['Inventory Items', adoption.inventory || 0],
                ['Active Workforce', adoption.workforce || 0],
                ['Delivery Operations', adoption.delivery || 0],
              ].map(([lbl, cnt]) => (
                <div key={String(lbl)} className="rounded-lg bg-[var(--bg-app)] px-3 py-2 flex justify-between">
                  <span>{String(lbl)}</span>
                  <strong>{Number(cnt)}</strong>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
          <h4 className="font-bold text-sm">Aggregated Branch Operational Performance ({branches.length})</h4>
          <div className="space-y-1.5 max-h-96 overflow-y-auto">
            {branches.map((br) => (
              <div key={String(br.branchId)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-semibold">
                    {String(br.businessName)} — {String(br.branchName)} ({String(br.branchCode)})
                  </div>
                  <div className="text-[10px] text-[var(--text-secondary)]">
                    {String(br.businessCategory)} • Status: {String(br.branchStatus)} • Staff: {Number(br.activeStaffCount || 0)}
                  </div>
                </div>
                <div className="flex flex-wrap gap-3 text-[11px] tabular-nums">
                  <span>Orders: <strong>{Number(br.orderVolume || 0)}</strong></span>
                  <span>Bookings: <strong>{Number(br.bookingVolume || 0)}</strong></span>
                  <span>
                    Occupancy:{' '}
                    <strong>
                      {br.occupancyRatePct === null ? 'N/A (No Rooms)' : `${String(br.occupancyRatePct)}%`}
                    </strong>
                  </span>
                  <span>Inventory: <strong>{Number(br.activeInventoryItems || 0)}</strong></span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  // Monitoring Mode (Sanitized for Technical Support, Super Admin, Root Admin)
  const health = (data?.health || {}) as Record<string, unknown>;
  const subs = (data?.subsystems || {}) as Record<string, unknown>;
  const checks = (health.checks || []) as Array<Record<string, unknown>>;
  const cronJobs = (subs.cronJobs || []) as Array<Record<string, unknown>>;
  const incidents = (data?.incidents || []) as Array<Record<string, unknown>>;
  const alerts = (data?.alerts || []) as Array<Record<string, unknown>>;
  const email24h = (subs.email24h || {}) as Record<string, number>;
  const wh24h = (subs.webhooks24h || {}) as Record<string, number>;
  const sec24h = (subs.security24h || {}) as Record<string, number>;

  return (
    <div className="space-y-5 text-xs">
      <div className="rounded-2xl border border-sky-500/30 bg-[var(--bg-surface)] p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-bold flex items-center gap-2">
            <Activity className="w-4 h-4 text-sky-400" /> Platform Health, Incidents &amp; Security Monitoring (Sanitized)
          </h3>
          <p className="text-[11px] text-[var(--text-secondary)]">
            No passwords, connection strings, API secrets, or private guest records are exposed in diagnostics.
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={loadData} className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 inline-flex items-center gap-1">
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
          {canManageMonitoring && (
            <button
              type="button"
              disabled={busy}
              onClick={() => postMonitoringAction({ action: 'record_snapshot' }, 'Health snapshot & alert scan completed.')}
              className="rounded-xl bg-sky-600 text-white px-3 py-1.5 font-semibold"
            >
              Run Health Probe &amp; Alert Scan
            </button>
          )}
        </div>
      </div>

      {/* Core Diagnostics Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2.5">
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="text-[10px] text-[var(--text-secondary)]">Health Verdict</div>
          <div className="text-base font-extrabold uppercase text-emerald-300">{String(health.verdict || 'healthy')}</div>
        </div>
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="text-[10px] text-[var(--text-secondary)]">DB Dialect &amp; Latency</div>
          <div className="text-base font-extrabold">{String(health.dialect || '')} ({Number(health.databaseLatencyMs || 0)}ms)</div>
        </div>
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="text-[10px] text-[var(--text-secondary)]">Email 24h (Sent / Failed)</div>
          <div className="text-base font-extrabold">{email24h.sent || 0} / {email24h.failed || 0}</div>
        </div>
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="text-[10px] text-[var(--text-secondary)]">Webhooks 24h (OK / Fail)</div>
          <div className="text-base font-extrabold">{wh24h.processed || 0} / {wh24h.failedOrInvalidSig || 0}</div>
        </div>
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="text-[10px] text-[var(--text-secondary)]">Auth Failures (24h)</div>
          <div className="text-base font-extrabold text-amber-300">{sec24h.authAndAccessFailures || 0}</div>
        </div>
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="text-[10px] text-[var(--text-secondary)]">Open Tenant LP Alerts</div>
          <div className="text-base font-extrabold">{sec24h.openLossPreventionAlerts || 0}</div>
        </div>
      </div>

      {/* Sanitized Subsystem Booleans + Scheduled Cron Status */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
          <h4 className="font-bold text-sm flex items-center gap-2">
            <Server className="w-4 h-4 text-sky-400" /> Infrastructure &amp; Security Readiness Checks
          </h4>
          {checks.map((c) => (
            <div key={String(c.key)} className="flex justify-between rounded-lg bg-[var(--bg-app)] px-3 py-2">
              <span>{String(c.label)}</span>
              <span className={c.ok ? 'text-emerald-300 font-bold' : 'text-amber-300 font-bold'}>{String(c.statusLabel)}</span>
            </div>
          ))}
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
          <h4 className="font-bold text-sm">Scheduled Jobs &amp; Automation Liveness (7d)</h4>
          {cronJobs.map((job) => {
            const jobKey = String(job.key);
            const curStatus = String(job.currentStatus || job.status || 'observed');
            return (
              <div key={jobKey} className="rounded-lg bg-[var(--bg-app)] px-3 py-2 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">{String(job.label)}</span>
                  <div className="flex items-center gap-2">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        curStatus === 'succeeded' || curStatus === 'observed'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : curStatus === 'failed' || curStatus === 'overdue'
                          ? 'bg-rose-500/15 text-rose-300'
                          : 'bg-amber-500/15 text-amber-300'
                      }`}
                    >
                      {curStatus.replace(/_/g, ' ')}
                    </span>
                    {canManageMonitoring && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          postMonitoringAction(
                            { action: 'retry_cron_job', jobKey },
                            `Executed ${String(job.label)} manually.`
                          )
                        }
                        className="px-2 py-0.5 rounded-lg border border-sky-500/40 bg-sky-500/10 text-sky-300 text-[10px] font-semibold"
                      >
                        Run / Retry
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-[var(--text-secondary)]">
                  <span>Runs 7d: {Number(job.runs7d || 0)}</span>
                  <span>Failed 7d: {Number(job.failedExecutions7d || 0)}</span>
                  <span>Retries 7d: {Number(job.totalRetries7d || 0)}</span>
                  {job.lastDurationMs != null && <span>Duration: {Number(job.lastDurationMs)}ms</span>}
                  {Boolean(job.lastRunAt) && <span>Last: {new Date(String(job.lastRunAt)).toLocaleString()}</span>}
                  {Boolean(job.nextScheduledAt) && <span>Next: {new Date(String(job.nextScheduledAt)).toLocaleString()}</span>}
                </div>
                {Boolean(job.lastError) && (
                  <div className="text-[10px] text-rose-300 truncate">Last error: {String(job.lastError)}</div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Security & Operational Alerts + Platform Incidents */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5">
          <h4 className="font-bold text-sm flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-400" /> Security &amp; Operational Alerts ({alerts.length})
          </h4>
          {alerts.length === 0 ? (
            <div className="text-[var(--text-secondary)] py-2 flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-400" /> Zero active security or operational alerts.
            </div>
          ) : (
            <div className="space-y-2 max-h-80 overflow-y-auto">
              {alerts.map((al) => {
                const id = String(al.id);
                return (
                  <div key={id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-1.5">
                    <div className="flex justify-between font-bold">
                      <span>{String(al.title)}</span>
                      <span className="uppercase text-[10px] text-amber-300">{String(al.status)}</span>
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">{String(al.summary)}</div>
                    {canManageMonitoring && !['resolved', 'dismissed'].includes(String(al.status)) && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        <input
                          value={alertNotes[id] || ''}
                          onChange={(e) => setAlertNotes((n) => ({ ...n, [id]: e.target.value }))}
                          placeholder="Notes..."
                          className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px]"
                        />
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            postMonitoringAction(
                              { action: 'update_alert', alertId: id, status: 'acknowledged', resolutionNotes: alertNotes[id] || '' },
                              'Alert acknowledged.'
                            )
                          }
                          className="rounded-lg bg-amber-600 text-white px-2.5 py-1 text-[10px] font-semibold"
                        >
                          Acknowledge
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            postMonitoringAction(
                              { action: 'update_alert', alertId: id, status: 'resolved', resolutionNotes: alertNotes[id] || 'Resolved cleanly' },
                              'Alert marked resolved.'
                            )
                          }
                          className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[10px] font-semibold"
                        >
                          Resolve
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
          <h4 className="font-bold text-sm flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-400" /> Infrastructure Incidents ({incidents.length})
          </h4>
          {canManageMonitoring && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const ok = await postMonitoringAction(
                  { action: 'create_incident', ...incForm },
                  'Platform incident logged cleanly.'
                );
                if (ok) setIncForm((f) => ({ ...f, title: '', description: '' }));
              }}
              className="grid grid-cols-1 sm:grid-cols-2 gap-2 border-b border-[var(--border-subtle)] pb-3"
            >
              <select
                value={incForm.category}
                onChange={(e) => setIncForm((f) => ({ ...f, category: e.target.value }))}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
              >
                <option value="api">API / Service</option>
                <option value="database">Database</option>
                <option value="storage">Storage</option>
                <option value="email">Email Delivery</option>
                <option value="webhook">Webhooks</option>
                <option value="cron">Scheduled Jobs</option>
                <option value="security">Security</option>
              </select>
              <select
                value={incForm.severity}
                onChange={(e) => setIncForm((f) => ({ ...f, severity: e.target.value }))}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
              >
                <option value="sev4_low">SEV-4 Low</option>
                <option value="sev3_medium">SEV-3 Medium</option>
                <option value="sev2_high">SEV-2 High</option>
                <option value="sev1_critical">SEV-1 Critical</option>
              </select>
              <input
                required
                value={incForm.title}
                onChange={(e) => setIncForm((f) => ({ ...f, title: e.target.value }))}
                placeholder="Incident title..."
                className="sm:col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
              />
              <input
                required
                value={incForm.description}
                onChange={(e) => setIncForm((f) => ({ ...f, description: e.target.value }))}
                placeholder="Description & impact (min 5 chars)..."
                className="sm:col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
              />
              <button type="submit" disabled={busy} className="sm:col-span-2 rounded-xl bg-rose-600 text-white py-1.5 font-semibold">
                Open Platform Incident
              </button>
            </form>
          )}

          <div className="space-y-2 max-h-72 overflow-y-auto">
            {incidents.map((inc) => {
              const id = String(inc.id);
              return (
                <div key={id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-1.5">
                  <div className="flex justify-between font-bold">
                    <span className="font-mono text-rose-300">
                      {String(inc.incident_ref)} — {String(inc.title)}
                    </span>
                    <span className="uppercase text-[10px]">{String(inc.status)}</span>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {String(inc.category)} • {String(inc.severity)} • {String(inc.description)}
                  </div>
                  {canManageMonitoring && String(inc.status) !== 'resolved' && (
                    <div className="flex gap-1.5 pt-1">
                      <input
                        value={incSummary[id] || ''}
                        onChange={(e) => setIncSummary((s) => ({ ...s, [id]: e.target.value }))}
                        placeholder="Resolution summary..."
                        className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px]"
                      />
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          postMonitoringAction(
                            { action: 'update_incident', incidentId: id, status: 'resolved', resolutionSummary: incSummary[id] || '' },
                            'Incident marked resolved.'
                          )
                        }
                        className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[10px] font-semibold"
                      >
                        Resolve
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
