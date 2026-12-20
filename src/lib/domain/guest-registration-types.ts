export type GuestFieldRequirement = 'hidden' | 'optional' | 'required';
export type GuestIdRequirementMode =
  | 'hidden'
  | 'optional_at_booking'
  | 'required_at_booking'
  | 'required_at_checkin';
export type ExpiredDocumentPolicy = 'warn' | 'block_booking' | 'block_checkin';

export type DocumentExpiryStatus =
  | 'valid'
  | 'expired'
  | 'expiring_before_checkin'
  | 'not_provided'
  | 'invalid_date';

export type GuestIdType =
  | ''
  | 'nin'
  | 'drivers_licence'
  | 'international_passport'
  | 'other_government_id';

export const GUEST_ID_TYPE_OPTIONS: Array<{
  value: Exclude<GuestIdType, ''>;
  label: string;
  numberLabel: string;
  placeholder: string;
}> = [
  {
    value: 'nin',
    label: 'National Identification Number (NIN)',
    numberLabel: '11-Digit NIN',
    placeholder: 'e.g. 1234 567 8901',
  },
  {
    value: 'drivers_licence',
    label: "Driver's Licence",
    numberLabel: "Driver's Licence Number",
    placeholder: 'e.g. ABC12345AA12',
  },
  {
    value: 'international_passport',
    label: 'International Passport',
    numberLabel: 'Passport Number',
    placeholder: 'e.g. A12345678',
  },
  {
    value: 'other_government_id',
    label: 'Other Government-Issued Identification',
    numberLabel: 'Identification Number',
    placeholder: 'Document number',
  },
];

export interface GuestRegistrationConfig {
  fields: {
    email: GuestFieldRequirement;
    address: GuestFieldRequirement;
    city: GuestFieldRequirement;
    stateRegion: GuestFieldRequirement;
    country: GuestFieldRequirement;
    nationality: GuestFieldRequirement;
    dateOfBirth: GuestFieldRequirement;
    gender: GuestFieldRequirement;
  };
  idRequirementMode: GuestIdRequirementMode;
  expiredDocumentPolicy: ExpiredDocumentPolicy;
  collectIdDocumentImage: boolean;
  idRetentionDays: number;
  privacyNoticeText: string;
}

export const DEFAULT_GUEST_REGISTRATION_CONFIG_CLIENT: GuestRegistrationConfig = {
  fields: {
    email: 'optional',
    address: 'optional',
    city: 'optional',
    stateRegion: 'optional',
    country: 'optional',
    nationality: 'optional',
    dateOfBirth: 'optional',
    gender: 'optional',
  },
  idRequirementMode: 'optional_at_booking',
  expiredDocumentPolicy: 'warn',
  collectIdDocumentImage: false,
  idRetentionDays: 90,
  privacyNoticeText:
    'Your guest registration details are used strictly for reservation management, hospitality services, and lawful check-in verification. Identification numbers and documents are encrypted and automatically purged after the property retention window.',
};

export interface GuestRegistrationFormValue {
  fullName: string;
  phone: string;
  email: string;
  address: string;
  city: string;
  stateRegion: string;
  country: string;
  nationality: string;
  dateOfBirth: string;
  gender: string;
  idType: GuestIdType;
  idNumber: string;
  idIssuingCountry: string;
  idExpiryDate: string;
  idDocumentDataUrl: string;
  privacyConsent: boolean;
}

export function createEmptyGuestRegistrationValue(
  overrides?: Partial<GuestRegistrationFormValue>
): GuestRegistrationFormValue {
  return {
    fullName: '',
    phone: '',
    email: '',
    address: '',
    city: '',
    stateRegion: '',
    country: '',
    nationality: '',
    dateOfBirth: '',
    gender: '',
    idType: '',
    idNumber: '',
    idIssuingCountry: '',
    idExpiryDate: '',
    idDocumentDataUrl: '',
    privacyConsent: false,
    ...overrides,
  };
}

export function validatePhoneClient(rawPhone: string): { valid: boolean; error?: string } {
  const raw = String(rawPhone || '').trim();
  if (!raw) return { valid: false, error: 'Phone number is required' };
  if (/[a-zA-Z]/.test(raw) || !/^[+\d\s\-().]+$/.test(raw)) {
    return { valid: false, error: 'Use digits and an optional country code (e.g. +2348031234567).' };
  }
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return { valid: false, error: 'Enter a valid Nigerian or international phone number (7–15 digits).' };
  }
  if (/^0+$/.test(digits) || new Set(digits.split('')).size <= 1) {
    return { valid: false, error: 'Enter a valid reachable phone number.' };
  }
  return { valid: true };
}

/**
 * Strictly validates Nigerian NIN format:
 * - Allows digits, spaces, and hyphens as separators only.
 * - Rejects letters or any other symbols (never strips letters silently).
 * - Requires exactly 11 numeric digits.
 * Note: Format validation confirms syntax only; not an external NIMC verification.
 */
export function validateNinFormat(
  rawNin: string
): { valid: boolean; normalized: string; error?: string } {
  const trimmed = String(rawNin || '').trim();
  if (!trimmed) {
    return { valid: false, normalized: '', error: 'NIN is required.' };
  }
  if (/[^0-9\s-]/.test(trimmed)) {
    return {
      valid: false,
      normalized: '',
      error: 'NIN must contain only 11 digits (spaces or hyphens allowed; letters and symbols are rejected).',
    };
  }
  const digits = trimmed.replace(/[\s-]/g, '');
  if (!/^\d{11}$/.test(digits)) {
    return {
      valid: false,
      normalized: '',
      error: `Nigerian NIN must contain exactly 11 digits (entered ${digits.length}).`,
    };
  }
  return { valid: true, normalized: digits };
}

/**
 * Strictly parses an ISO YYYY-MM-DD date string and verifies calendar validity (e.g. rejects 2027-02-30).
 */
export function parseStrictCalendarDate(rawDate: string): string | null {
  const trimmed = String(rawDate || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return trimmed;
}

export function evaluateDocumentExpiry(
  expiryDateStr?: string | null,
  checkInDateStr?: string | null,
  todayOverrideStr?: string
): {
  status: DocumentExpiryStatus;
  label: string;
  warning?: string;
} {
  const raw = String(expiryDateStr || '').trim();
  if (!raw) {
    return {
      status: 'not_provided',
      label: 'Expiry date not provided',
    };
  }

  const parsed = parseStrictCalendarDate(raw);
  if (!parsed) {
    return {
      status: 'invalid_date',
      label: 'Invalid calendar date',
      warning: 'Document expiry date is not a valid calendar date (use YYYY-MM-DD).',
    };
  }

  const today =
    todayOverrideStr && parseStrictCalendarDate(todayOverrideStr)
      ? todayOverrideStr
      : new Date().toISOString().slice(0, 10);

  if (parsed < today) {
    return {
      status: 'expired',
      label: 'Expired document',
      warning: `This identification document expired on ${parsed}.`,
    };
  }

  const checkIn = checkInDateStr ? parseStrictCalendarDate(checkInDateStr.slice(0, 10)) : null;
  if (checkIn && parsed < checkIn) {
    return {
      status: 'expiring_before_checkin',
      label: 'Expiring before check-in',
      warning: `Document expires on ${parsed}, which is before your planned check-in date (${checkIn}).`,
    };
  }

  return {
    status: 'valid',
    label: 'Valid document',
  };
}
