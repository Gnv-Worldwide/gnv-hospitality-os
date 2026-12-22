-- 018: Strict Tenant-Isolation RLS Policy & Privilege Hardening for public.trial_claims
-- Forward-only, transactional, and safely repeatable.
-- Replaces legacy broad {public} trial_claims_platform_access policy without modifying existing
-- businesses, customers, subscriptions, or trial_claims records.
-- NOTE: trial_claims.id is TEXT PRIMARY KEY generated in application code via crypto.randomUUID(),
-- so no sequence privileges are required.

BEGIN;

REVOKE ALL ON TABLE public.trial_claims FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.trial_claims FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.trial_claims FROM authenticated;
  END IF;
END $$;

ALTER TABLE public.trial_claims ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS trial_claims_platform_access ON public.trial_claims;
DROP POLICY IF EXISTS trial_claims_tenant_isolation ON public.trial_claims;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist; run migration 008 before 018.';
  END IF;

  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trial_claims TO hospitality_rls_enforced;

  CREATE POLICY trial_claims_tenant_isolation ON public.trial_claims
    FOR ALL
    TO hospitality_rls_enforced
    USING (
      business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    WITH CHECK (
      business_id = NULLIF(current_setting('app.current_business_id', true), '')
    );
END $$;

COMMIT;
