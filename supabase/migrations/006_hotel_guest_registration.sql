-- HOSPITALITY OS — Migration 006: Hotel Booking Customer Information, Configurable Guest Registration & Secure ID Handling
-- Preserves existing records and enforces tenant isolation via PostgreSQL Row Level Security (RLS).

ALTER TABLE customers ADD COLUMN IF NOT EXISTS city TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS state_region TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS nationality TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS gender TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS privacy_consent_at TIMESTAMPTZ;

ALTER TABLE business_profiles
  ADD COLUMN IF NOT EXISTS guest_registration_config_json TEXT NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS guest_registrations (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  reservation_id TEXT UNIQUE REFERENCES reservations(id) ON DELETE CASCADE,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  phone_normalized TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  state_region TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  nationality TEXT NOT NULL DEFAULT '',
  date_of_birth TEXT NOT NULL DEFAULT '',
  gender TEXT NOT NULL DEFAULT '',
  id_type TEXT NOT NULL DEFAULT '' CHECK(id_type IN ('', 'nin', 'drivers_licence', 'international_passport', 'other_government_id')),
  id_number_encrypted TEXT NOT NULL DEFAULT '',
  id_number_masked TEXT NOT NULL DEFAULT '',
  id_issuing_country TEXT NOT NULL DEFAULT '',
  id_expiry_date TEXT NOT NULL DEFAULT '',
  id_document_storage_path TEXT NOT NULL DEFAULT '',
  id_document_mime TEXT NOT NULL DEFAULT '',
  id_document_retention_until TIMESTAMPTZ,
  id_document_deleted_at TIMESTAMPTZ,
  id_verified_at TIMESTAMPTZ,
  id_verified_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  privacy_consent_given INTEGER NOT NULL DEFAULT 0,
  privacy_consent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_guest_registrations_business ON guest_registrations(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_guest_registrations_phone ON guest_registrations(business_id, phone_normalized);
CREATE INDEX IF NOT EXISTS idx_guest_registrations_customer ON guest_registrations(business_id, customer_id);
CREATE INDEX IF NOT EXISTS idx_guest_registrations_retention ON guest_registrations(id_document_retention_until)
  WHERE id_document_deleted_at IS NULL;

ALTER TABLE guest_registrations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_guest_registrations ON guest_registrations;
CREATE POLICY tenant_isolation_guest_registrations ON guest_registrations
  USING (current_setting('app.current_business_id', true) IS NULL OR current_setting('app.current_business_id', true) = '' OR business_id = current_setting('app.current_business_id', true))
  WITH CHECK (current_setting('app.current_business_id', true) IS NULL OR current_setting('app.current_business_id', true) = '' OR business_id = current_setting('app.current_business_id', true));
