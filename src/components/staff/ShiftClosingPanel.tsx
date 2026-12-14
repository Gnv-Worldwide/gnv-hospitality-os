'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Lock, AlertCircle, CheckCircle2 } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

interface ShiftStockLine {
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  openingQty: number;
  receivedQty: number;
  issuedInQty: number;
  soldOrConsumedQty: number;
  damagedQty: number;
  wastageQty: number;
  returnedQty: number;
  expectedClosingQty: number;
}

interface ShiftSummary {
  shiftId: string;
  businessDate: string;
  departmentName: string;
  branchName: string;
  itemsSoldCount: number;
  grossSales: number;
  discountsTotal: number;
  netSales: number;
  cashTotal: number;
  cardTotal: number;
  transferTotal: number;
  digitalTotal: number;
  outstandingTotal: number;
  refundsTotal: number;
  returnsTotal: number;
  complimentaryTotal: number;
  damagedTotal: number;
  wastageTotal: number;
  stockLines: ShiftStockLine[];
}

export function ShiftClosingPanel({
  departmentId,
  currency,
  onClosed,
}: {
  departmentId: string;
  currency: string;
  onClosed: () => void;
}) {
  const [shift, setShift] = useState<{ id: string; scheduled_close_at: string } | null>(null);
  const [summary, setSummary] = useState<ShiftSummary | null>(null);
  const [declaredCash, setDeclaredCash] = useState('');
  const [physicalCounts, setPhysicalCounts] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  const loadShift = useCallback(async () => {
    const res = await fetch(`/api/staff/shift?departmentId=${encodeURIComponent(departmentId)}`);
    if (!res.ok) return;
    const json = await res.json();
    setShift(json.shift);
    setSummary(json.summary);
    setDeclaredCash(String(json.summary?.cashTotal ?? 0));
    const counts: Record<string, string> = {};
    for (const line of json.summary?.stockLines || []) {
      counts[line.productId] = String(line.expectedClosingQty);
    }
    setPhysicalCounts(counts);
  }, [departmentId]);

  useEffect(() => {
    loadShift();
  }, [loadShift]);

  const handleCloseShift = async () => {
    if (!shift || !summary) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const numericCounts: Record<string, number> = {};
      for (const [k, v] of Object.entries(physicalCounts)) {
        numericCounts[k] = Number(v);
      }

      const res = await fetch('/api/staff/shift', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shiftId: shift.id,
          declaredCash: Number(declaredCash || 0),
          physicalCounts: numericCounts,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setFeedback({ ok: false, msg: json.error || 'Failed to close shift' });
        return;
      }
      setFeedback({
        ok: true,
        msg: `Shift closed & locked permanently! Report ${json.reportRef} submitted to CEO/Manager Dashboard (STAFF CLOSED).`,
      });
      loadShift();
      onClosed();
    } finally {
      setSubmitting(false);
    }
  };

  if (!summary) {
    return <div className="p-6 text-sm text-[var(--text-secondary)]">Loading active shift reconciliation...</div>;
  }

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="text-xs space-y-0.5">
          <div className="font-bold text-sm text-amber-300 flex items-center gap-2">
            <Lock className="w-4 h-4" /> End of Day Sales Closing — {summary.departmentName}
          </div>
          <p className="text-[var(--text-secondary)]">
            Scheduled automatic close cutoff: <strong>{shift ? new Date(shift.scheduled_close_at).toLocaleString() : '—'}</strong>.
            Closing locks this shift permanently and submits a report copy to the CEO Dashboard.
          </p>
        </div>
        <button
          type="button"
          disabled={submitting}
          onClick={handleCloseShift}
          className="rounded-xl bg-rose-600 hover:bg-rose-500 text-white px-5 py-2.5 text-xs font-bold shrink-0 shadow-lg disabled:opacity-50"
        >
          {submitting ? 'Closing Shift...' : 'END SALES / CLOSE SHIFT'}
        </button>
      </div>

      {feedback && (
        <div
          className={`rounded-xl border p-4 text-xs flex items-center gap-2 ${
            feedback.ok ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400' : 'border-rose-500/40 bg-rose-500/10 text-rose-400'
          }`}
        >
          {feedback.ok ? <CheckCircle2 className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
          <span>{feedback.msg}</span>
        </div>
      )}

      {/* Financial Totals Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
        {[
          ['Items Sold', summary.itemsSoldCount],
          ['Net Sales', formatMoney(summary.netSales, currency)],
          ['Cash Expected', formatMoney(summary.cashTotal, currency)],
          ['POS / Card', formatMoney(summary.cardTotal, currency)],
          ['Bank Transfer', formatMoney(summary.transferTotal, currency)],
          ['Online / Digital', formatMoney(summary.digitalTotal, currency)],
          ['Outstanding', formatMoney(summary.outstandingTotal, currency)],
          ['Refunds', formatMoney(summary.refundsTotal, currency)],
          ['Returns', formatMoney(summary.returnsTotal, currency)],
          ['Complimentary', formatMoney(summary.complimentaryTotal, currency)],
          ['Damaged Value', formatMoney(summary.damagedTotal, currency)],
          ['Wastage Value', formatMoney(summary.wastageTotal, currency)],
        ].map(([label, val]) => (
          <div key={String(label)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="text-[11px] text-[var(--text-secondary)]">{label}</div>
            <div className="text-sm font-bold tabular-nums mt-1">{val}</div>
          </div>
        ))}
      </div>

      {/* Cash Drawer Declaration */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold">Cash Drawer Declaration</h3>
          <p className="text-xs text-[var(--text-secondary)]">
            Enter actual cash counted in drawer. Any variance against expected cash ({formatMoney(summary.cashTotal, currency)}) is flagged for management review.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-xs text-[var(--text-secondary)]">Declared Cash:</span>
          <input
            type="number"
            step="0.01"
            value={declaredCash}
            onChange={(e) => setDeclaredCash(e.target.value)}
            className="w-40 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-sm font-bold tabular-nums"
          />
        </div>
      </div>

      {/* Stock Physical Count Reconciliation */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto space-y-3">
        <h3 className="text-sm font-semibold">Department Stock Reconciliation (Opening → Movements → Physical Count)</h3>
        <table className="w-full text-xs text-left">
          <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
            <tr>
              <th className="py-2 pr-3">Product</th>
              <th className="py-2 pr-3">Opening</th>
              <th className="py-2 pr-3">Received/In</th>
              <th className="py-2 pr-3">Sold/Used</th>
              <th className="py-2 pr-3">Damaged/Waste</th>
              <th className="py-2 pr-3">Expected Closing</th>
              <th className="py-2">Actual Physical Count</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {summary.stockLines.map((line) => {
              const actual = Number(physicalCounts[line.productId] ?? line.expectedClosingQty);
              const variance = Number((actual - line.expectedClosingQty).toFixed(2));
              return (
                <tr key={line.productId}>
                  <td className="py-2.5 pr-3 font-medium">
                    {line.productName} <span className="text-[var(--text-secondary)]">({line.unit})</span>
                  </td>
                  <td className="py-2.5 pr-3 tabular-nums">{line.openingQty}</td>
                  <td className="py-2.5 pr-3 tabular-nums">{line.receivedQty + line.issuedInQty}</td>
                  <td className="py-2.5 pr-3 tabular-nums">{line.soldOrConsumedQty}</td>
                  <td className="py-2.5 pr-3 tabular-nums text-rose-400">{line.damagedQty + line.wastageQty}</td>
                  <td className="py-2.5 pr-3 tabular-nums font-bold">{line.expectedClosingQty}</td>
                  <td className="py-2.5 flex items-center gap-2">
                    <input
                      type="number"
                      step="0.01"
                      value={physicalCounts[line.productId] ?? String(line.expectedClosingQty)}
                      onChange={(e) =>
                        setPhysicalCounts((prev) => ({ ...prev, [line.productId]: e.target.value }))
                      }
                      className="w-24 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 tabular-nums"
                    />
                    {variance !== 0 && (
                      <span className={`font-semibold ${variance < 0 ? 'text-rose-400' : 'text-amber-400'}`}>
                        {variance > 0 ? `+${variance}` : variance}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
