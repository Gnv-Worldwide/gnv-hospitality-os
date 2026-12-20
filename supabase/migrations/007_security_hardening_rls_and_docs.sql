-- HOSPITALITY OS — Migration 007: Security Hardening, Document Expiry/Retention Tracking & Multi-Tenant RLS
-- Safe incremental migration preserving all existing business, guest, booking, and financial records.

ALTER TABLE guest_registrations
  ADD COLUMN IF NOT EXISTS id_expiry_status TEXT NOT NULL DEFAULT 'not_provided';

ALTER TABLE guest_registrations
  ADD COLUMN IF NOT EXISTS id_document_storage_provider TEXT NOT NULL DEFAULT 'local_encrypted';

ALTER TABLE guest_registrations
  ADD COLUMN IF NOT EXISTS id_purge_attempts INTEGER NOT NULL DEFAULT 0;

ALTER TABLE guest_registrations
  ADD COLUMN IF NOT EXISTS id_purge_last_error TEXT NOT NULL DEFAULT '';

-- Backfill id_document_storage_provider for any existing uploaded paths
UPDATE guest_registrations
SET id_document_storage_provider = CASE
  WHEN id_document_storage_path = '' THEN ''
  WHEN id_document_storage_path LIKE 'guest-id/%' THEN 'supabase_private'
  ELSE 'local_encrypted'
END
WHERE id_document_storage_provider = 'local_encrypted'
  AND id_document_storage_path != '';

CREATE INDEX IF NOT EXISTS idx_guest_registrations_purge_retry
  ON guest_registrations(id_document_retention_until, id_purge_attempts)
  WHERE id_document_deleted_at IS NULL AND id_document_storage_path != '';

-- Harden and expand Row-Level Security across all tenant-owned tables.
-- Note: using `set_config('app.current_business_id', $1, true)` inside transaction-scoped helpers
-- sets transaction-local context that automatically resets to '' on COMMIT/ROLLBACK across pooled connections.

DO $$
DECLARE
  tbl TEXT;
  strict_tables TEXT[] := ARRAY[
    'branches',
    'departments',
    'employees',
    'tables',
    'room_categories',
    'rooms',
    'reservations',
    'products',
    'stock_movements',
    'orders',
    'department_orders',
    'payments',
    'expenses',
    'daily_closing_reports',
    'loss_prevention_alerts',
    'audit_logs',
    'payment_provider_configs',
    'business_bank_accounts',
    'business_payment_methods',
    'bank_transfer_submissions',
    'virtual_payment_accounts',
    'cashier_sessions',
    'stock_count_audits',
    'approval_requests',
    'customer_folios',
    'folio_charges',
    'guest_registrations'
  ];
BEGIN
  FOREACH tbl IN ARRAY strict_tables LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = tbl
    ) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON %I', tbl, tbl);
      -- Also drop legacy policy names from 001_initial_schema.sql if present
      EXECUTE format(
        'CREATE POLICY tenant_isolation_%I ON %I USING (
          current_setting(''app.current_business_id'', true) IS NULL
          OR current_setting(''app.current_business_id'', true) = ''''
          OR business_id = current_setting(''app.current_business_id'', true)
        ) WITH CHECK (
          current_setting(''app.current_business_id'', true) IS NULL
          OR current_setting(''app.current_business_id'', true) = ''''
          OR business_id = current_setting(''app.current_business_id'', true)
        )',
        tbl, tbl
      );
    END IF;
  END LOOP;
END $$;

-- Clean up differently-named legacy policies from 001_initial_schema.sql so every policy handles empty string '' cleanly
DROP POLICY IF EXISTS tenant_isolation_payment_configs ON payment_provider_configs;
DROP POLICY IF EXISTS tenant_isolation_bank_accounts ON business_bank_accounts;
DROP POLICY IF EXISTS tenant_isolation_folios ON customer_folios;
DROP POLICY IF EXISTS tenant_isolation_folio_charges ON folio_charges;

-- Customers table: tenant-scoped walk-ins (business_id IS NOT NULL) stay isolated to that business,
-- while global registered customer accounts (business_id IS NULL) remain resolvable.
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_customers ON customers;
CREATE POLICY tenant_isolation_customers ON customers
  USING (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR business_id IS NULL
    OR business_id = current_setting('app.current_business_id', true)
  )
  WITH CHECK (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR business_id IS NULL
    OR business_id = current_setting('app.current_business_id', true)
  );
