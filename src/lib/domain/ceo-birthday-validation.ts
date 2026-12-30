export const LAGOS_TIMEZONE = 'Africa/Lagos';
export const CEO_BIRTHDAY_LAGOS_HOUR = 7;

export const BIRTHDAY_MONTH_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '01', label: 'January' },
  { value: '02', label: 'February' },
  { value: '03', label: 'March' },
  { value: '04', label: 'April' },
  { value: '05', label: 'May' },
  { value: '06', label: 'June' },
  { value: '07', label: 'July' },
  { value: '08', label: 'August' },
  { value: '09', label: 'September' },
  { value: '10', label: 'October' },
  { value: '11', label: 'November' },
  { value: '12', label: 'December' },
];

export interface LagosDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  isoDate: string;
  timestampLabel: string;
}

export type CeoDobValidationResult =
  | { valid: true; normalizedDate: string; year: number; month: number; day: number }
  | { valid: false; error: string };

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function getLagosDateTimeParts(referenceDate: Date = new Date()): LagosDateTimeParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: LAGOS_TIMEZONE,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = formatter.formatToParts(referenceDate);
  const lookup = (type: Intl.DateTimeFormatPartTypes): number => {
    const val = parts.find((p) => p.type === type)?.value || '0';
    return Number(val);
  };
  const year = lookup('year');
  const month = lookup('month');
  const day = lookup('day');
  const hour = lookup('hour') === 24 ? 0 : lookup('hour');
  const minute = lookup('minute');
  const second = lookup('second');
  const pad = (n: number) => String(n).padStart(2, '0');
  const isoDate = `${year}-${pad(month)}-${pad(day)}`;
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    isoDate,
    timestampLabel: `${isoDate} ${pad(hour)}:${pad(minute)}:${pad(second)} WAT`,
  };
}

export function isWithinLagosBirthdayWindow(referenceDate: Date = new Date()): boolean {
  const lagos = getLagosDateTimeParts(referenceDate);
  return lagos.hour >= CEO_BIRTHDAY_LAGOS_HOUR;
}

/**
 * Validates CEO Date of Birth in strict YYYY-MM-DD calendar format:
 * - Rejects malformed dates and impossible calendar dates (e.g. Feb 30, Feb 29 on non-leap years)
 * - Rejects future dates or today's date in Africa/Lagos
 * - Rejects years prior to 1900
 */
export function validateCeoDateOfBirth(
  raw: unknown,
  referenceDate: Date = new Date()
): CeoDobValidationResult {
  if (typeof raw !== 'string') {
    return {
      valid: false,
      error: 'CEO Date of Birth is required in YYYY-MM-DD format.',
    };
  }
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return {
      valid: false,
      error: 'Please enter a valid CEO Date of Birth in YYYY-MM-DD format.',
    };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return { valid: false, error: 'Invalid CEO Date of Birth.' };
  }
  if (year < 1900) {
    return { valid: false, error: 'Please enter a valid CEO Date of Birth (year 1900 or later).' };
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return { valid: false, error: 'Please enter a valid calendar Date of Birth.' };
  }

  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return {
      valid: false,
      error: 'Please enter a valid calendar date for CEO Date of Birth.',
    };
  }

  const todayLagos = getLagosDateTimeParts(referenceDate);
  if (trimmed >= todayLagos.isoDate) {
    return {
      valid: false,
      error: 'CEO Date of Birth must be a valid past calendar date (future dates are not permitted).',
    };
  }

  return {
    valid: true,
    normalizedDate: trimmed,
    year,
    month,
    day,
  };
}

/**
 * Resolves the celebration calendar date for a given target year:
 * - Standard dates celebrate on exact month & day.
 * - Leap-day birthdays (Feb 29) celebrate on Feb 29 in leap years, and on Feb 28 in non-leap years.
 */
export function getCelebrationDateForYear(
  dobIso: string,
  targetYear: number
): { month: number; day: number; celebrationDate: string; leapAdjusted: boolean } | null {
  const match = String(dobIso || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const origMonth = Number(match[2]);
  const origDay = Number(match[3]);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (origMonth === 2 && origDay === 29 && !isLeapYear(targetYear)) {
    return {
      month: 2,
      day: 28,
      celebrationDate: `${targetYear}-02-28`,
      leapAdjusted: true,
    };
  }
  return {
    month: origMonth,
    day: origDay,
    celebrationDate: `${targetYear}-${pad(origMonth)}-${pad(origDay)}`,
    leapAdjusted: false,
  };
}
