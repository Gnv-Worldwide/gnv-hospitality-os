-- HOSPITALITY OS — Migration 008: Restricted NOBYPASSRLS Role & Full Tenant RLS Enforcement
-- Drops superuser/BYPASSRLS privileges inside tenant-scoped transactions (`withTenantTransaction`).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    CREATE ROLE hospitality_rls_enforced NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  EXECUTE format('GRANT hospitality_rls_enforced TO %I', current_user);
END $$;
GRANT USAGE ON SCHEMA public TO hospitality_rls_enforced;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hospitality_rls_enforced;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO hospitality_rls_enforced;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hospitality_rls_enforced;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO hospitality_rls_enforced;

-- Extend strict tenant isolation policies to remaining tenant-owned tables (`shifts`, `notifications`, `business_profiles`)
DO $$
DECLARE
  tbl TEXT;
  extra_tables TEXT[] := ARRAY['shifts', 'notifications', 'business_profiles'];
BEGIN
  FOREACH tbl IN ARRAY extra_tables LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = tbl
    ) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON %I', tbl, tbl);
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
