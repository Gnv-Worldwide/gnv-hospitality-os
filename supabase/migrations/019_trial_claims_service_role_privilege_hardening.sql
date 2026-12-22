-- 019: Least-Privilege service_role Hardening for public.trial_claims
-- Forward-only, transactional, and safely repeatable.
-- Conditionally revokes all table privileges on public.trial_claims from service_role
-- if that PostgreSQL role exists, while preserving required SELECT, INSERT, UPDATE, DELETE
-- privileges for hospitality_rls_enforced and preserving all existing business,
-- subscription, and trial_claims records.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.trial_claims FROM service_role;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist; run migrations 008 and 018 before 019.';
  END IF;

  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trial_claims TO hospitality_rls_enforced;
END $$;

COMMIT;
