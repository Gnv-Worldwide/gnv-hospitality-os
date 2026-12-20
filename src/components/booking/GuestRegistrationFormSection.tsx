'use client';

import React, { useState } from 'react';
import { ChevronDown, ChevronUp, FileCheck2, ShieldCheck, UserCheck } from 'lucide-react';
import {
  DEFAULT_GUEST_REGISTRATION_CONFIG_CLIENT,
  evaluateDocumentExpiry,
  GUEST_ID_TYPE_OPTIONS,
  GuestIdType,
  GuestRegistrationConfig,
  GuestRegistrationFormValue,
  validateNinFormat,
  validatePhoneClient,
} from '@/lib/domain/guest-registration-types';

export function GuestRegistrationFormSection({
  value,
  onChange,
  config,
  stage = 'booking',
  checkInDate,
  compact = false,
  fieldErrors = {},
  returningBanner,
}: {
  value: GuestRegistrationFormValue;
  onChange: (updater: (prev: GuestRegistrationFormValue) => GuestRegistrationFormValue) => void;
  config?: GuestRegistrationConfig | null;
  stage?: 'booking' | 'checkin';
  checkInDate?: string;
  compact?: boolean;
  fieldErrors?: Record<string, string>;
  returningBanner?: string | null;
}) {
  const cfg = config || DEFAULT_GUEST_REGISTRATION_CONFIG_CLIENT;

  const hasRequiredOptionalField = Object.values(cfg.fields).some((req) => req === 'required');
  const [showAdditional, setShowAdditional] = useState(!compact || hasRequiredOptionalField);
  const idRequired =
    (stage === 'booking' && cfg.idRequirementMode === 'required_at_booking') ||
    (stage === 'checkin' &&
      (cfg.idRequirementMode === 'required_at_checkin' || cfg.idRequirementMode === 'required_at_booking'));
  const [showIdSection, setShowIdSection] = useState(
    idRequired || Boolean(value.idType || value.idNumber)
  );
  const [fileError, setFileError] = useState<string | null>(null);

  const phoneCheck = value.phone.trim() ? validatePhoneClient(value.phone) : { valid: true };
  const ninCheck =
    value.idType === 'nin' && value.idNumber.trim() ? validateNinFormat(value.idNumber) : { valid: true };
  const expiryEval =
    value.idType && value.idType !== 'nin'
      ? evaluateDocumentExpiry(value.idExpiryDate, checkInDate)
      : null;
  const selectedIdMeta = GUEST_ID_TYPE_OPTIONS.find((opt) => opt.value === value.idType);

  const isVisible = (key: keyof GuestRegistrationConfig['fields']) => cfg.fields[key] !== 'hidden';
  const isReq = (key: keyof GuestRegistrationConfig['fields']) => cfg.fields[key] === 'required';

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setFileError(null);
    const file = e.target.files?.[0];
    if (!file) {
      onChange((p) => ({ ...p, idDocumentDataUrl: '' }));
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setFileError('Document image/PDF must be 5 MB or smaller.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      onChange((p) => ({ ...p, idDocumentDataUrl: result }));
    };
    reader.readAsDataURL(file);
  };

  const inputCls =
    'w-full min-h-[44px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-sm sm:text-xs focus:outline-none focus:ring-2 focus:ring-sky-500/40';

  return (
    <div className="space-y-4">
      {returningBanner && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300 flex items-center gap-2">
          <UserCheck className="w-4 h-4 shrink-0" />
          <span>{returningBanner}</span>
        </div>
      )}

      {/* 1. Mandatory Guest Information */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-app)]/50 p-3.5 space-y-3">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-bold uppercase tracking-wide text-sky-400">
            Guest Information
          </h4>
          <span className="text-[11px] text-[var(--text-secondary)]">* Required fields</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1">
              Full Name <span className="text-rose-400">*</span>
            </label>
            <input
              type="text"
              required
              autoComplete="name"
              value={value.fullName}
              onChange={(e) => onChange((p) => ({ ...p, fullName: e.target.value }))}
              placeholder="e.g. Chidi Okonkwo"
              className={inputCls}
            />
            {fieldErrors.fullName && (
              <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.fullName}</p>
            )}
          </div>

          <div>
            <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1">
              Phone Number <span className="text-rose-400">*</span>
            </label>
            <input
              type="tel"
              required
              autoComplete="tel"
              inputMode="tel"
              value={value.phone}
              onChange={(e) => onChange((p) => ({ ...p, phone: e.target.value }))}
              placeholder="+234 803 123 4567 or +44..."
              className={inputCls}
            />
            {(fieldErrors.phone || (!phoneCheck.valid && value.phone.trim())) && (
              <p className="mt-1 text-[11px] text-rose-400">
                {fieldErrors.phone || phoneCheck.error}
              </p>
            )}
          </div>
        </div>
      </div>

      {/* 2. Additional Customer Information (Configurable, Optional by default) */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-app)]/50 p-3.5 space-y-3">
        <button
          type="button"
          onClick={() => setShowAdditional((v) => !v)}
          className="w-full flex items-center justify-between text-left min-h-[36px]"
        >
          <div>
            <h4 className="text-xs font-bold uppercase tracking-wide text-[var(--text-primary)]">
              Additional Information
            </h4>
            <p className="text-[11px] text-[var(--text-secondary)]">
              {hasRequiredOptionalField
                ? 'Includes details requested by this hotel'
                : 'Optional contact & residence details'}
            </p>
          </div>
          {showAdditional ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </button>

        {showAdditional && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            {isVisible('email') && (
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">
                  Email Address {isReq('email') ? <span className="text-rose-400">*</span> : '(Optional)'}
                </label>
                <input
                  type="email"
                  required={isReq('email')}
                  autoComplete="email"
                  value={value.email}
                  onChange={(e) => onChange((p) => ({ ...p, email: e.target.value }))}
                  placeholder="guest@email.com"
                  className={inputCls}
                />
                {fieldErrors.email && <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.email}</p>}
              </div>
            )}

            {isVisible('country') && (
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">
                  Country of Residence {isReq('country') ? <span className="text-rose-400">*</span> : '(Optional)'}
                </label>
                <input
                  type="text"
                  required={isReq('country')}
                  autoComplete="country-name"
                  value={value.country}
                  onChange={(e) => onChange((p) => ({ ...p, country: e.target.value }))}
                  placeholder="e.g. Nigeria, United Kingdom"
                  className={inputCls}
                />
                {fieldErrors.country && <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.country}</p>}
              </div>
            )}

            {isVisible('address') && (
              <div className="sm:col-span-2">
                <label className="block text-xs text-[var(--text-secondary)] mb-1">
                  Residential Address {isReq('address') ? <span className="text-rose-400">*</span> : '(Optional)'}
                </label>
                <input
                  type="text"
                  required={isReq('address')}
                  autoComplete="street-address"
                  value={value.address}
                  onChange={(e) => onChange((p) => ({ ...p, address: e.target.value }))}
                  placeholder="Street address"
                  className={inputCls}
                />
                {fieldErrors.address && <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.address}</p>}
              </div>
            )}

            {isVisible('city') && (
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">
                  City {isReq('city') ? <span className="text-rose-400">*</span> : '(Optional)'}
                </label>
                <input
                  type="text"
                  required={isReq('city')}
                  autoComplete="address-level2"
                  value={value.city}
                  onChange={(e) => onChange((p) => ({ ...p, city: e.target.value }))}
                  placeholder="e.g. Lagos, Abuja, Enugu"
                  className={inputCls}
                />
                {fieldErrors.city && <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.city}</p>}
              </div>
            )}

            {isVisible('stateRegion') && (
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">
                  State / Region {isReq('stateRegion') ? <span className="text-rose-400">*</span> : '(Optional)'}
                </label>
                <input
                  type="text"
                  required={isReq('stateRegion')}
                  autoComplete="address-level1"
                  value={value.stateRegion}
                  onChange={(e) => onChange((p) => ({ ...p, stateRegion: e.target.value }))}
                  placeholder="e.g. Lagos State"
                  className={inputCls}
                />
                {fieldErrors.stateRegion && <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.stateRegion}</p>}
              </div>
            )}

            {isVisible('nationality') && (
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">
                  Nationality {isReq('nationality') ? <span className="text-rose-400">*</span> : '(Optional)'}
                </label>
                <input
                  type="text"
                  required={isReq('nationality')}
                  value={value.nationality}
                  onChange={(e) => onChange((p) => ({ ...p, nationality: e.target.value }))}
                  placeholder="e.g. Nigerian"
                  className={inputCls}
                />
                {fieldErrors.nationality && <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.nationality}</p>}
              </div>
            )}

            {isVisible('dateOfBirth') && (
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">
                  Date of Birth {isReq('dateOfBirth') ? <span className="text-rose-400">*</span> : '(Optional)'}
                </label>
                <input
                  type="date"
                  required={isReq('dateOfBirth')}
                  value={value.dateOfBirth}
                  onChange={(e) => onChange((p) => ({ ...p, dateOfBirth: e.target.value }))}
                  className={inputCls}
                />
                {fieldErrors.dateOfBirth && <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.dateOfBirth}</p>}
              </div>
            )}

            {isVisible('gender') && (
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">
                  Gender {isReq('gender') ? <span className="text-rose-400">*</span> : '(Optional)'}
                </label>
                <select
                  required={isReq('gender')}
                  value={value.gender}
                  onChange={(e) => onChange((p) => ({ ...p, gender: e.target.value }))}
                  className={inputCls}
                >
                  <option value="">Prefer not to specify</option>
                  <option value="Female">Female</option>
                  <option value="Male">Male</option>
                  <option value="Other">Other</option>
                </select>
                {fieldErrors.gender && <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.gender}</p>}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. Identification Details */}
      {cfg.idRequirementMode !== 'hidden' && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-app)]/50 p-3.5 space-y-3">
          <button
            type="button"
            onClick={() => setShowIdSection((v) => !v)}
            className="w-full flex items-center justify-between text-left min-h-[36px]"
          >
            <div className="flex items-center gap-2">
              <FileCheck2 className="w-4 h-4 text-amber-400 shrink-0" />
              <div>
                <h4 className="text-xs font-bold uppercase tracking-wide text-[var(--text-primary)]">
                  Identification Details {idRequired ? <span className="text-rose-400">*</span> : '(Optional)'}
                </h4>
                <p className="text-[11px] text-[var(--text-secondary)]">
                  {cfg.idRequirementMode === 'required_at_checkin' && stage === 'booking'
                    ? 'Required by hotel at physical check-in (optional to add now)'
                    : idRequired
                      ? 'Required by this hotel for registration'
                      : 'Add NIN, Driver’s Licence, or Passport to speed up check-in'}
                </p>
              </div>
            </div>
            {showIdSection ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>

          {showIdSection && (
            <div className="space-y-3 pt-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-[var(--text-secondary)] mb-1">
                    Identification Type {idRequired && <span className="text-rose-400">*</span>}
                  </label>
                  <select
                    required={idRequired}
                    value={value.idType}
                    onChange={(e) => onChange((p) => ({ ...p, idType: e.target.value as GuestIdType }))}
                    className={inputCls}
                  >
                    <option value="">Select ID document type...</option>
                    {GUEST_ID_TYPE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  {fieldErrors.idType && <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.idType}</p>}
                </div>

                {value.idType && (
                  <div>
                    <label className="block text-xs text-[var(--text-secondary)] mb-1">
                      {selectedIdMeta?.numberLabel || 'Identification Number'}{' '}
                      {(idRequired || Boolean(value.idType)) && <span className="text-rose-400">*</span>}
                    </label>
                    <input
                      type="text"
                      required={idRequired || Boolean(value.idType)}
                      value={value.idNumber}
                      onChange={(e) => onChange((p) => ({ ...p, idNumber: e.target.value }))}
                      placeholder={selectedIdMeta?.placeholder || 'Document number'}
                      className={inputCls}
                    />
                    {(fieldErrors.idNumber || (value.idType === 'nin' && !ninCheck.valid)) && (
                      <p className="mt-1 text-[11px] text-rose-400">
                        {fieldErrors.idNumber || ('error' in ninCheck ? ninCheck.error : undefined)}
                      </p>
                    )}
                    {value.idType === 'nin' && ninCheck.valid && value.idNumber.trim() && (
                      <p className="mt-1 text-[10px] text-[var(--text-secondary)]">
                        NIN syntax valid (11 digits). Manual reception inspection required at check-in — no external government ID verification API is connected.
                      </p>
                    )}
                    {value.idType && value.idType !== 'nin' && value.idNumber.trim().length >= 5 && (
                      <p className="mt-1 text-[10px] text-[var(--text-secondary)]">
                        Document format accepted. Manual reception verification required at check-in — no external government ID verification API is connected.
                      </p>
                    )}
                  </div>
                )}

                {value.idType && value.idType !== 'nin' && (
                  <>
                    <div>
                      <label className="block text-xs text-[var(--text-secondary)] mb-1">
                        Issuing Country {value.idType === 'international_passport' && <span className="text-rose-400">*</span>}
                      </label>
                      <input
                        type="text"
                        required={value.idType === 'international_passport'}
                        value={value.idIssuingCountry}
                        onChange={(e) => onChange((p) => ({ ...p, idIssuingCountry: e.target.value }))}
                        placeholder="e.g. Nigeria"
                        className={inputCls}
                      />
                      {fieldErrors.idIssuingCountry && (
                        <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.idIssuingCountry}</p>
                      )}
                    </div>
                    <div>
                      <label className="block text-xs text-[var(--text-secondary)] mb-1">
                        Expiry Date (if applicable)
                      </label>
                      <input
                        type="date"
                        value={value.idExpiryDate}
                        onChange={(e) => onChange((p) => ({ ...p, idExpiryDate: e.target.value }))}
                        className={inputCls}
                      />
                      {expiryEval && (
                        <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                              expiryEval.status === 'valid'
                                ? 'bg-emerald-500/15 text-emerald-400'
                                : expiryEval.status === 'expired' || expiryEval.status === 'invalid_date'
                                  ? 'bg-rose-500/15 text-rose-400'
                                  : expiryEval.status === 'expiring_before_checkin'
                                    ? 'bg-amber-500/15 text-amber-300'
                                    : 'bg-slate-500/15 text-slate-300'
                            }`}
                          >
                            {expiryEval.label}
                          </span>
                          {expiryEval.warning && (
                            <span className="text-[11px] text-amber-300">{expiryEval.warning}</span>
                          )}
                        </div>
                      )}
                      {fieldErrors.idExpiryDate && (
                        <p className="mt-1 text-[11px] text-rose-400">{fieldErrors.idExpiryDate}</p>
                      )}
                    </div>
                  </>
                )}
              </div>

              {cfg.collectIdDocumentImage && value.idType && (
                <div className="space-y-2">
                  <label className="block text-xs text-[var(--text-secondary)]">
                    Upload Identification Document Image / Scan (Private Encrypted Storage, max 5 MB)
                  </label>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,application/pdf"
                    onChange={handleFileChange}
                    className="w-full text-xs text-[var(--text-secondary)] file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:bg-sky-600/20 file:text-sky-300"
                  />
                  {fileError && <p className="text-[11px] text-rose-400">{fileError}</p>}
                  {value.idDocumentDataUrl && (
                    <p className="text-[11px] text-emerald-400">Document attached ready for encrypted upload.</p>
                  )}
                </div>
              )}

              {(value.idNumber || value.idDocumentDataUrl) && (
                <label className="flex items-start gap-2.5 text-[11px] text-[var(--text-secondary)] cursor-pointer rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 p-2.5">
                  <input
                    type="checkbox"
                    checked={value.privacyConsent}
                    onChange={(e) => onChange((p) => ({ ...p, privacyConsent: e.target.checked }))}
                    className="mt-0.5 shrink-0"
                  />
                  <span>
                    <strong className="text-[var(--text-primary)] inline-flex items-center gap-1 mr-1">
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" /> Privacy Consent:
                    </strong>
                    {cfg.privacyNoticeText}
                  </span>
                </label>
              )}
              {fieldErrors.privacyConsent && (
                <p className="text-[11px] text-rose-400">{fieldErrors.privacyConsent}</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
