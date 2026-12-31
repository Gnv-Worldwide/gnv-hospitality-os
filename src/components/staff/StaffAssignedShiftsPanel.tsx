'use client';

import React, { useMemo, useState } from 'react';
import { CalendarClock, Clock3, RefreshCw } from 'lucide-react';
import type { StaffShiftStatus } from '@/lib/domain/hr-shifts';

export interface StaffAssignedShiftItem {
  id: string;
  shift_date: string;
  start_time: string;
  end_time: string;
  branch_id: string;
  branch_name: string;
  department_id?: string | null;
  department_name?: string | null;
  shiftStatus: StaffShiftStatus;
  status?: StaffShiftStatus;
  cleanNotes?: string;
  notes?: string;
  cancellationReason?: string;
  timezone?: string;
  isOvernight?: boolean;
}

export interface StaffShiftsSummary {
  activeCount: number;
  upcomingCount: number;
  completedCount: number;
  cancelledCount: number;
  totalCount: number;
  timezone?: string;
  lagosToday?: string;
  lagosNowTime?: string;
}

function formatShiftDateLabel(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate;
  try {
    const [y, m, d] = isoDate.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    return new Intl.DateTimeFormat('en-NG', {
      timeZone: 'Africa/Lagos',
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(dt);
  } catch {
    return isoDate;
  }
}

const STATUS_BADGE: Record<StaffShiftStatus, { label: string; cls: string }> = {
  active: { label: 'ACTIVE NOW', cls: 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30' },
  upcoming: { label: 'UPCOMING', cls: 'bg-sky-500/15 text-sky-400 border border-sky-500/30' },
  completed: { label: 'COMPLETED', cls: 'bg-slate-500/15 text-slate-300 border border-slate-500/30' },
  cancelled: { label: 'CANCELLED', cls: 'bg-rose-500/15 text-rose-400 border border-rose-500/30' },
};

export function StaffAssignedShiftsPanel({
  schedules,
  summary,
  loading = false,
  error = '',
  onRefresh,
}: {
  schedules: StaffAssignedShiftItem[];
  summary?: StaffShiftsSummary | null;
  loading?: boolean;
  error?: string;
  onRefresh: () => void;
}) {
  const [filter, setFilter] = useState<'active_upcoming' | 'active' | 'all' | 'cancelled'>('active_upcoming');

  const visibleShifts = useMemo(() => {
    if (filter === 'active_upcoming') {
      return schedules.filter((s) => s.shiftStatus === 'active' || s.shiftStatus === 'upcoming');
    }
    if (filter === 'active') {
      return schedules.filter((s) => s.shiftStatus === 'active');
    }
    if (filter === 'cancelled') {
      return schedules.filter((s) => s.shiftStatus === 'cancelled');
    }
    return schedules;
  }, [filter, schedules]);

  const activeCount = summary?.activeCount ?? schedules.filter((s) => s.shiftStatus === 'active').length;
  const upcomingCount = summary?.upcomingCount ?? schedules.filter((s) => s.shiftStatus === 'upcoming').length;
  const cancelledCount = summary?.cancelledCount ?? schedules.filter((s) => s.shiftStatus === 'cancelled').length;

  return (
    <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold flex items-center gap-2">
            <CalendarClock className="w-4 h-4 text-sky-400" /> My Assigned Shifts
          </h2>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Private staff schedule • {summary?.timezone || 'Africa/Lagos'} (WAT)
            {summary?.lagosToday ? ` • Today: ${summary.lagosToday}${summary.lagosNowTime ? ` ${summary.lagosNowTime}` : ''}` : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {[
            ['active_upcoming', `Upcoming & Active (${activeCount + upcomingCount})`],
            ['active', `Active (${activeCount})`],
            ['all', `All (${schedules.length})`],
            ['cancelled', `Cancelled (${cancelledCount})`],
          ].map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key as typeof filter)}
              className={`rounded-xl px-2.5 py-1.5 font-semibold transition ${
                filter === key
                  ? 'bg-sky-600 text-white'
                  : 'border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-sky-500/50'
              }`}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-2.5 py-1.5 font-semibold hover:border-sky-500 disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-300 flex items-center justify-between gap-2">
          <span>{error}</span>
          <button type="button" onClick={onRefresh} className="underline font-semibold shrink-0">
            Retry
          </button>
        </div>
      )}

      {loading && schedules.length === 0 ? (
        <div className="py-6 text-center text-xs text-[var(--text-secondary)]">Loading assigned shifts...</div>
      ) : visibleShifts.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 px-4 text-center text-xs text-[var(--text-secondary)]">
          {filter === 'active_upcoming'
            ? 'No active or upcoming shifts assigned to your account right now.'
            : filter === 'active'
              ? 'You do not have an active scheduled shift at this moment.'
              : filter === 'cancelled'
                ? 'No cancelled shifts recorded.'
                : 'No shift assignments found for your account.'}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
          {visibleShifts.map((shift) => {
            const st = shift.shiftStatus || 'upcoming';
            const badge = STATUS_BADGE[st] || STATUS_BADGE.upcoming;
            const noteText = shift.cleanNotes ?? shift.notes ?? '';
            return (
              <div
                key={shift.id}
                className={`rounded-xl border p-3.5 space-y-2 ${
                  st === 'active'
                    ? 'border-emerald-500/40 bg-emerald-500/5'
                    : st === 'cancelled'
                      ? 'border-rose-500/30 bg-rose-500/5 opacity-80'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-[var(--text-primary)]">
                    {formatShiftDateLabel(shift.shift_date)}
                  </span>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${badge.cls}`}>
                    {badge.label}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 font-mono text-[12px] font-semibold text-sky-400">
                  <Clock3 className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {shift.start_time} – {shift.end_time} ({shift.timezone || 'Africa/Lagos'})
                  </span>
                  {shift.isOvernight && (
                    <span className="text-[10px] font-sans text-amber-300">(Overnight)</span>
                  )}
                </div>

                <div className="text-[11px] text-[var(--text-secondary)] space-y-0.5">
                  <div>
                    Department: <strong className="text-[var(--text-primary)]">{shift.department_name || 'Assigned Branch'}</strong>
                  </div>
                  <div>
                    Branch: <strong className="text-[var(--text-primary)]">{shift.branch_name}</strong>
                  </div>
                </div>

                {st === 'cancelled' && shift.cancellationReason && (
                  <div className="rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300">
                    Cancelled: {shift.cancellationReason}
                  </div>
                )}
                {noteText && (
                  <div className="rounded-lg bg-[var(--bg-app)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
                    Note: {noteText}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
