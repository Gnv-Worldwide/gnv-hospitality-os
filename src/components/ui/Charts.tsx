'use client';

import React from 'react';

export function HorizontalBarChart({
  title,
  subtitle,
  data,
  formatValue,
  accentClass = 'bg-sky-500',
}: {
  title: string;
  subtitle?: string;
  data: Array<{ id?: string; label: string; value: number; meta?: string }>;
  formatValue: (v: number) => string;
  accentClass?: string;
}) {
  const max = Math.max(1, ...data.map((d) => d.value));
  return (
    <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
      <div className="mb-4">
        <h3 className="text-sm font-semibold">{title}</h3>
        {subtitle && <p className="text-xs text-[var(--text-secondary)]">{subtitle}</p>}
      </div>
      {data.length === 0 ? (
        <div className="py-8 text-center text-xs text-[var(--text-secondary)]">No recorded data yet.</div>
      ) : (
        <div className="space-y-3">
          {data.map((item, index) => {
            const pct = Math.max(2, Math.min(100, (item.value / max) * 100));
            return (
              <div key={item.id ?? `${item.label}-${index}`} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium truncate pr-2">
                    {item.label}
                    {item.meta ? <span className="ml-1.5 text-[var(--text-secondary)]">({item.meta})</span> : null}
                  </span>
                  <span className="tabular-nums font-semibold shrink-0">{formatValue(item.value)}</span>
                </div>
                <div className="h-2 w-full rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                  <div className={`h-full rounded-full ${accentClass} transition-all`} style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ComparisonPairChart({
  title,
  leftLabel,
  leftValue,
  rightLabel,
  rightValue,
  formatValue,
}: {
  title: string;
  leftLabel: string;
  leftValue: number;
  rightLabel: string;
  rightValue: number;
  formatValue: (v: number) => string;
}) {
  const total = Math.max(1, leftValue + rightValue);
  const leftPct = Math.round((leftValue / total) * 100);
  const rightPct = 100 - leftPct;

  return (
    <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
      <h3 className="text-sm font-semibold">{title}</h3>
      <div className="grid grid-cols-2 gap-3">
        <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
          <div className="text-xs text-[var(--text-secondary)]">{leftLabel}</div>
          <div className="text-lg font-bold tabular-nums mt-0.5 text-sky-400">{formatValue(leftValue)}</div>
          <div className="text-[11px] text-[var(--text-secondary)]">{leftPct}% share</div>
        </div>
        <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
          <div className="text-xs text-[var(--text-secondary)]">{rightLabel}</div>
          <div className="text-lg font-bold tabular-nums mt-0.5 text-emerald-400">{formatValue(rightValue)}</div>
          <div className="text-[11px] text-[var(--text-secondary)]">{rightPct}% share</div>
        </div>
      </div>
      <div className="h-3 w-full rounded-full overflow-hidden flex bg-[var(--bg-elevated)]">
        <div className="bg-sky-500 h-full transition-all" style={{ width: `${leftPct}%` }} />
        <div className="bg-emerald-500 h-full transition-all" style={{ width: `${rightPct}%` }} />
      </div>
    </div>
  );
}
