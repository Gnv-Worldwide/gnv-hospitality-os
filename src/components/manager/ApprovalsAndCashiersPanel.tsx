'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ClipboardCheck, ShieldCheck, Wallet, XCircle } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

export function ApprovalsManagerPanel({
  currency,
  branchId,
  onChanged,
}: {
  currency: string;
  branchId: string;
  onChanged: () => void;
}) {
  const [requests, setRequests] = useState<Array<Record<string, unknown>>>([]);
  const [msg, setMsg] = useState('');
  const [fetchErr, setFetchErr] = useState('');

  const loadApprovals = useCallback(async () => {
    setFetchErr('');
    try {
      const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
      const res = await fetch(`/api/manager/approvals${qs}`);
      if (res.ok) {
        setRequests((await res.json()).requests || []);
      }
    } catch {
      setFetchErr('Unable to reach server for approval queue. Please retry.');
    }
  }, [branchId]);

  useEffect(() => {
    loadApprovals();
  }, [loadApprovals]);

  const handleDecision = async (requestId: string, decision: 'approved' | 'rejected') => {
    const reviewNotes = window.prompt(`Enter ${decision} note (optional):`) || '';
    try {
      const res = await fetch('/api/manager/approvals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, decision, reviewNotes }),
      });
      const json = await res.json();
      setMsg(res.ok ? `Request ${decision} & executed.` : json.error);
      loadApprovals();
      onChanged();
    } catch {
      setMsg('Network error while submitting approval decision.');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-base font-bold flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-sky-400" /> Management Approval Queue
          </h3>
          <p className="text-xs text-[var(--text-secondary)]">
            Staff cannot independently delete/reverse sales, change prices, approve refunds, or adjust stock without your authorization.
          </p>
        </div>
        {msg && <span className="text-xs px-3 py-1 rounded-lg bg-emerald-500/15 text-emerald-400">{msg}</span>}
      </div>

      {fetchErr && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-300 flex items-center justify-between">
          <span>{fetchErr}</span>
          <button type="button" onClick={loadApprovals} className="underline font-semibold">Retry</button>
        </div>
      )}

      {requests.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-secondary)]">
          No approval requests in queue.
        </div>
      ) : (
        <div className="space-y-3">
          {requests.map((r) => (
            <div key={String(r.id)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-xs space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="px-2.5 py-0.5 rounded-full bg-sky-500/15 text-sky-400 font-bold uppercase text-[10px]">
                    {String(r.request_type).replace(/_/g, ' ')}
                  </span>
                  <span className="font-semibold">{String(r.requested_by_name)}</span>
                  <span className="text-[var(--text-secondary)]">
                    • {String(r.branch_name)} {r.department_name ? `/ ${String(r.department_name)}` : ''}
                  </span>
                </div>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                    r.status === 'pending'
                      ? 'bg-amber-500/15 text-amber-400'
                      : r.status === 'approved'
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : 'bg-rose-500/15 text-rose-400'
                  }`}
                >
                  {String(r.status)}
                </span>
              </div>

              <div className="text-sm">{String(r.reason)}</div>
              <div className="font-mono text-[11px] text-[var(--text-secondary)] bg-[var(--bg-elevated)] p-2 rounded-lg">
                Target: {String(r.entity_type)} ({String(r.entity_id)}) • Payload: {String(r.payload_json)} • Currency: {currency}
              </div>

              {r.status === 'pending' ? (
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => handleDecision(String(r.id), 'approved')}
                    className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white px-3.5 py-1.5 font-semibold"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" /> Approve & Execute
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDecision(String(r.id), 'rejected')}
                    className="inline-flex items-center gap-1 rounded-xl border border-rose-500/40 text-rose-400 px-3.5 py-1.5 font-semibold"
                  >
                    <XCircle className="w-3.5 h-3.5" /> Reject
                  </button>
                </div>
              ) : (
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Reviewed by <strong>{String(r.reviewed_by_name)}</strong>
                  {r.review_notes ? ` — "${String(r.review_notes)}"` : ''}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function CashiersAndStockAuditsPanel({
  currency,
  branchId,
}: {
  currency: string;
  branchId: string;
}) {
  const [sessions, setSessions] = useState<Array<Record<string, unknown>>>([]);
  const [audits, setAudits] = useState<Array<Record<string, unknown>>>([]);

  useEffect(() => {
    const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
    fetch(`/api/manager/cashiers${qs}`)
      .then((r) => (r.ok ? r.json() : { sessions: [], stockAudits: [] }))
      .then((json) => {
        setSessions(json.sessions || []);
        setAudits(json.stockAudits || []);
      })
      .catch(() => undefined);
  }, [branchId]);

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto space-y-3">
        <h3 className="text-sm font-semibold flex items-center gap-2">
          <Wallet className="w-4 h-4 text-sky-400" /> Cashier Accountability Ledger (Opening → Sales/Refunds/Expenses → Expected vs Actual)
        </h3>
        <table className="w-full text-xs text-left">
          <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
            <tr>
              <th className="py-2 pr-3">Cashier</th>
              <th className="py-2 pr-3">Branch / Dept</th>
              <th className="py-2 pr-3">Opening</th>
              <th className="py-2 pr-3">Cash Sales</th>
              <th className="py-2 pr-3">Refunds</th>
              <th className="py-2 pr-3">Expenses</th>
              <th className="py-2 pr-3">Expected</th>
              <th className="py-2 pr-3">Actual</th>
              <th className="py-2">Variance</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {sessions.length === 0 ? (
              <tr>
                <td colSpan={9} className="py-6 text-center text-[var(--text-secondary)]">
                  No cashier drawer sessions recorded yet.
                </td>
              </tr>
            ) : (
              sessions.map((s) => (
                <tr key={String(s.id)}>
                  <td className="py-2 pr-3 font-semibold">{String(s.cashierName)}</td>
                  <td className="py-2 pr-3">{String(s.branchName)} / {String(s.departmentName)}</td>
                  <td className="py-2 pr-3 tabular-nums">{formatMoney(Number(s.openingCash), currency)}</td>
                  <td className="py-2 pr-3 tabular-nums text-emerald-400">{formatMoney(Number(s.cashSales), currency)}</td>
                  <td className="py-2 pr-3 tabular-nums">{formatMoney(Number(s.cashRefunds), currency)}</td>
                  <td className="py-2 pr-3 tabular-nums">{formatMoney(Number(s.cashExpenses), currency)}</td>
                  <td className="py-2 pr-3 tabular-nums font-semibold">{formatMoney(Number(s.expectedCash), currency)}</td>
                  <td className="py-2 pr-3 tabular-nums">
                    {s.actualCash !== null ? formatMoney(Number(s.actualCash), currency) : 'OPEN'}
                  </td>
                  <td className={`py-2 tabular-nums font-bold ${Number(s.cashVariance) !== 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                    {s.status === 'closed' ? formatMoney(Number(s.cashVariance), currency) : 'Active'}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto space-y-3">
        <h3 className="text-sm font-semibold flex items-center gap-2">
          <ClipboardCheck className="w-4 h-4 text-amber-400" /> Physical Stock Count & Custodian Variance Audits
        </h3>
        <table className="w-full text-xs text-left">
          <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
            <tr>
              <th className="py-2 pr-3">Product</th>
              <th className="py-2 pr-3">Branch / Dept</th>
              <th className="py-2 pr-3">Stock Custodian</th>
              <th className="py-2 pr-3">Expected</th>
              <th className="py-2 pr-3">Counted</th>
              <th className="py-2 pr-3">Variance</th>
              <th className="py-2">Counted By</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {audits.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-6 text-center text-[var(--text-secondary)]">
                  No physical stock count audits recorded yet.
                </td>
              </tr>
            ) : (
              audits.map((a) => (
                <tr key={String(a.id)}>
                  <td className="py-2 pr-3 font-semibold">{String(a.product_name)}</td>
                  <td className="py-2 pr-3">{String(a.branch_name)} / {String(a.department_name)}</td>
                  <td className="py-2 pr-3 font-medium text-sky-400">{String(a.custodian_name)}</td>
                  <td className="py-2 pr-3 tabular-nums">{String(a.expected_qty)} {String(a.unit)}</td>
                  <td className="py-2 pr-3 tabular-nums">{String(a.counted_qty)} {String(a.unit)}</td>
                  <td className={`py-2 pr-3 tabular-nums font-bold ${Number(a.variance_qty) < 0 ? 'text-rose-400' : Number(a.variance_qty) > 0 ? 'text-amber-400' : 'text-emerald-400'}`}>
                    {Number(a.variance_qty) > 0 ? `+${a.variance_qty}` : String(a.variance_qty)}
                  </td>
                  <td className="py-2">{String(a.counted_by_name)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
