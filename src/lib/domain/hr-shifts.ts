import type { DbClient } from '@/lib/db/client';
import { DomainError } from '@/lib/utils/format';

export const DEFAULT_HOSPITALITY_TIMEZONE = 'Africa/Lagos';

export type StaffShiftStatus = 'active' | 'upcoming' | 'completed' | 'cancelled';

export interface ParsedShiftScheduleNotes {
  statusOverride: 'cancelled' | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancellationReason: string;
  cleanNotes: string;
}

const CANCEL_PREFIX_RE = /^\[\[CANCELLED\|([^|\]]*)\|([^|\]]*)\|([^\]]*)\]\]\s*/;

function sanitizeMarkerField(value: string): string {
  return String(value || '')
    .replace(/[|\[\]\r\n]+/g, ' ')
    .trim()
    .slice(0, 180);
}

/**
 * Encodes optional shift cancellation state inside the existing `notes` column
 * so production PostgreSQL and SQLite stay schema-compatible without DDL changes.
 */
export function encodeShiftScheduleNotes(params: {
  notes?: string;
  cancelledAt?: string | null;
  cancelledBy?: string | null;
  cancellationReason?: string | null;
}): string {
  const cleanNotes = String(params.notes || '').replace(CANCEL_PREFIX_RE, '').trim();
  if (!params.cancelledAt) {
    return cleanNotes;
  }
  const ts = sanitizeMarkerField(params.cancelledAt);
  const actor = sanitizeMarkerField(params.cancelledBy || '');
  const reason = sanitizeMarkerField(params.cancellationReason || '');
  return `[[CANCELLED|${ts}|${actor}|${reason}]]${cleanNotes ? ` ${cleanNotes}` : ''}`;
}

export function parseShiftScheduleNotes(rawNotes: unknown): ParsedShiftScheduleNotes {
  const text = String(rawNotes || '');
  const match = text.match(CANCEL_PREFIX_RE);
  if (!match) {
    return {
      statusOverride: null,
      cancelledAt: null,
      cancelledBy: null,
      cancellationReason: '',
      cleanNotes: text.trim(),
    };
  }
  return {
    statusOverride: 'cancelled',
    cancelledAt: match[1] || null,
    cancelledBy: match[2] || null,
    cancellationReason: match[3] || '',
    cleanNotes: text.slice(match[0].length).trim(),
  };
}

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function isValidTimeHHmm(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function addDaysToIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function getNowInTimezone(
  timezone: string = DEFAULT_HOSPITALITY_TIMEZONE,
  referenceDate: Date = new Date()
): {
  timezone: string;
  localDate: string;
  localHHmm: string;
  localMinutes: number;
  nowMs: number;
} {
  const tz = timezone || DEFAULT_HOSPITALITY_TIMEZONE;
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(referenceDate).map((p) => [p.type, p.value]));
    const hourNum = Number(parts.hour === '24' ? '0' : parts.hour);
    const minNum = Number(parts.minute);
    const hour = String(hourNum).padStart(2, '0');
    const minute = String(minNum).padStart(2, '0');
    return {
      timezone: tz,
      localDate: `${parts.year}-${parts.month}-${parts.day}`,
      localHHmm: `${hour}:${minute}`,
      localMinutes: hourNum * 60 + minNum,
      nowMs: referenceDate.getTime(),
    };
  } catch {
    const fallbackMs = referenceDate.getTime() + 60 * 60 * 1000;
    const wat = new Date(fallbackMs);
    const localDate = wat.toISOString().slice(0, 10);
    const localHHmm = wat.toISOString().slice(11, 16);
    const [h, m] = localHHmm.split(':').map(Number);
    return {
      timezone: DEFAULT_HOSPITALITY_TIMEZONE,
      localDate,
      localHHmm,
      localMinutes: h * 60 + m,
      nowMs: referenceDate.getTime(),
    };
  }
}

export function formatLagosDate(referenceDate: Date = new Date()): string {
  return getNowInTimezone(DEFAULT_HOSPITALITY_TIMEZONE, referenceDate).localDate;
}

/**
 * Resolves a calendar date + HH:MM time in the target IANA timezone to epoch ms.
 * Handles non-DST Africa/Lagos cleanly and remains timezone-accurate generally.
 */
export function zonedDateTimeToEpochMs(
  isoDate: string,
  hhmm: string,
  timezone: string = DEFAULT_HOSPITALITY_TIMEZONE
): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const approxUtc = Date.UTC(y, m - 1, d, hh, mm, 0, 0);
  const tz = timezone || DEFAULT_HOSPITALITY_TIMEZONE;
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const probe = new Date(approxUtc);
    const parts = Object.fromEntries(fmt.formatToParts(probe).map((p) => [p.type, p.value]));
    const zonedAsUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour === '24' ? '0' : parts.hour),
      Number(parts.minute),
      Number(parts.second),
      0
    );
    const offsetMs = zonedAsUtc - approxUtc;
    return approxUtc - offsetMs;
  } catch {
    return approxUtc - 60 * 60 * 1000;
  }
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function resolveShiftWindowEpochMs(
  shiftDate: string,
  startTime: string,
  endTime: string,
  timezone: string = DEFAULT_HOSPITALITY_TIMEZONE
): { startMs: number; endMs: number; isOvernight: boolean } {
  const startMs = zonedDateTimeToEpochMs(shiftDate, startTime, timezone);
  const isOvernight = toMinutes(endTime) <= toMinutes(startTime);
  const endDate = isOvernight ? addDaysToIsoDate(shiftDate, 1) : shiftDate;
  const endMs = zonedDateTimeToEpochMs(endDate, endTime, timezone);
  return { startMs, endMs, isOvernight };
}

export function enrichShiftScheduleRow<T extends Record<string, unknown>>(
  row: T,
  referenceDate: Date = new Date()
): T & {
  shiftStatus: StaffShiftStatus;
  status: StaffShiftStatus;
  cleanNotes: string;
  cancellationReason: string;
  cancelledAt: string | null;
  timezone: string;
  isActiveNow: boolean;
  isUpcoming: boolean;
  isOvernight: boolean;
  startAtIso: string;
  endAtIso: string;
} {
  const timezone = String(row.branch_timezone || row.timezone || DEFAULT_HOSPITALITY_TIMEZONE);
  const shiftDate = String(row.shift_date || '');
  const startTime = String(row.start_time || '08:00');
  const endTime = String(row.end_time || '17:00');
  const parsedNotes = parseShiftScheduleNotes(row.notes);

  let startMs = referenceDate.getTime();
  let endMs = referenceDate.getTime();
  let isOvernight = false;

  if (isValidIsoDate(shiftDate) && isValidTimeHHmm(startTime) && isValidTimeHHmm(endTime)) {
    const win = resolveShiftWindowEpochMs(shiftDate, startTime, endTime, timezone);
    startMs = win.startMs;
    endMs = win.endMs;
    isOvernight = win.isOvernight;
  }

  const nowMs = referenceDate.getTime();
  let shiftStatus: StaffShiftStatus;
  if (parsedNotes.statusOverride === 'cancelled') {
    shiftStatus = 'cancelled';
  } else if (nowMs >= startMs && nowMs < endMs) {
    shiftStatus = 'active';
  } else if (nowMs < startMs) {
    shiftStatus = 'upcoming';
  } else {
    shiftStatus = 'completed';
  }

  return {
    ...row,
    notes: parsedNotes.cleanNotes,
    cleanNotes: parsedNotes.cleanNotes,
    cancellationReason: parsedNotes.cancellationReason,
    cancelledAt: parsedNotes.cancelledAt,
    shiftStatus,
    status: shiftStatus,
    timezone,
    isActiveNow: shiftStatus === 'active',
    isUpcoming: shiftStatus === 'upcoming',
    isOvernight,
    startAtIso: new Date(startMs).toISOString(),
    endAtIso: new Date(endMs).toISOString(),
  };
}

const STATUS_SORT_RANK: Record<StaffShiftStatus, number> = {
  active: 0,
  upcoming: 1,
  completed: 2,
  cancelled: 3,
};

export function enrichAndSortEmployeeShifts<T extends Record<string, unknown>>(
  rows: T[],
  referenceDate: Date = new Date()
) {
  return rows
    .map((row) => enrichShiftScheduleRow(row, referenceDate))
    .sort((a, b) => {
      const rankDiff = STATUS_SORT_RANK[a.shiftStatus] - STATUS_SORT_RANK[b.shiftStatus];
      if (rankDiff !== 0) return rankDiff;
      if (a.shiftStatus === 'active' || a.shiftStatus === 'upcoming') {
        const cmpDate = String(a.shift_date).localeCompare(String(b.shift_date));
        if (cmpDate !== 0) return cmpDate;
        return String(a.start_time).localeCompare(String(b.start_time));
      }
      const cmpDateDesc = String(b.shift_date).localeCompare(String(a.shift_date));
      if (cmpDateDesc !== 0) return cmpDateDesc;
      return String(b.start_time).localeCompare(String(a.start_time));
    });
}

/**
 * Prevents duplicate or time-overlapping non-cancelled shift assignments
 * for the same employee (evaluated in branch / Africa/Lagos timezone).
 */
export async function assertNoOverlappingShift(
  db: DbClient,
  params: {
    businessId: string;
    employeeId: string;
    shiftDate: string;
    startTime: string;
    endTime: string;
    timezone?: string;
    excludeShiftId?: string;
  }
): Promise<void> {
  const tz = params.timezone || DEFAULT_HOSPITALITY_TIMEZONE;
  const prevDate = addDaysToIsoDate(params.shiftDate, -1);
  const nextDate = addDaysToIsoDate(params.shiftDate, 1);

  const candidates = (await db
    .prepare(
      `SELECT id, shift_date, start_time, end_time, notes
       FROM employee_shift_schedules
       WHERE business_id = ? AND employee_id = ? AND shift_date IN (?, ?, ?)`
    )
    .all(params.businessId, params.employeeId, prevDate, params.shiftDate, nextDate)) as Array<{
    id: string;
    shift_date: string;
    start_time: string;
    end_time: string;
    notes: string;
  }>;

  const target = resolveShiftWindowEpochMs(params.shiftDate, params.startTime, params.endTime, tz);

  for (const row of candidates) {
    if (params.excludeShiftId && String(row.id) === params.excludeShiftId) continue;
    const meta = parseShiftScheduleNotes(row.notes);
    if (meta.statusOverride === 'cancelled') continue;
    if (!isValidIsoDate(row.shift_date) || !isValidTimeHHmm(row.start_time) || !isValidTimeHHmm(row.end_time)) {
      continue;
    }

    const existing = resolveShiftWindowEpochMs(row.shift_date, row.start_time, row.end_time, tz);
    if (target.startMs < existing.endMs && existing.startMs < target.endMs) {
      throw new DomainError(
        `Duplicate or overlapping shift assignment detected on ${row.shift_date} (${row.start_time}–${row.end_time} ${tz}).`,
        409,
        'DUPLICATE_SHIFT_ASSIGNMENT'
      );
    }
  }
}
