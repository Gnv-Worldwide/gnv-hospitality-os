-- ============================================================================
-- Migration 028: Additive FORCE ROW LEVEL SECURITY & Invite Token Lookup Hardening
-- Safe, additive, and idempotent. Preserves all existing RLS policies without weakening.
-- ============================================================================

BEGIN;

-- 1. Enforce FORCE ROW LEVEL SECURITY on audit_logs, employee_invitations, and subscriptions
--    So even non-superuser / NOBYPASSRLS table owners cannot bypass tenant RLS policies.
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs FORCE ROW LEVEL SECURITY;

ALTER TABLE public.employee_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_invitations FORCE ROW LEVEL SECURITY;

ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions FORCE ROW LEVEL SECURITY;

-- 2. Tightly scoped pre-authentication invite lookup helper (64-char SHA-256 token_hash match only, LIMIT 1).
--    Allows unauthenticated invite preview / acceptance under NOBYPASSRLS (hospitality_rls_enforced)
--    before a tenant business_id is known, without relaxing employee_invitations RLS policies.
CREATE OR REPLACE FUNCTION public.lookup_employee_invitation_by_token_hash(p_token_hash TEXT)
RETURNS TABLE (
  id TEXT,
  business_id TEXT,
  email TEXT,
  full_name TEXT,
  role TEXT,
  status TEXT,
  expires_at TEXT,
  business_name TEXT,
  branch_name TEXT,
  department_name TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT i.id,
         i.business_id,
         i.email,
         i.full_name,
         i.role,
         i.status,
         i.expires_at,
         b.name AS business_name,
         br.name AS branch_name,
         d.name AS department_name
  FROM public.employee_invitations i
  JOIN public.businesses b ON b.id = i.business_id
  JOIN public.branches br ON br.id = i.branch_id
  LEFT JOIN public.departments d ON d.id = i.department_id
  WHERE LOWER(BTRIM(COALESCE(p_token_hash, ''))) ~ '^[0-9a-f]{64}$'
    AND i.token_hash = LOWER(BTRIM(p_token_hash))
  LIMIT 1;
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist.';
  END IF;

  REVOKE ALL ON FUNCTION public.lookup_employee_invitation_by_token_hash(TEXT) FROM PUBLIC;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.lookup_employee_invitation_by_token_hash(TEXT) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.lookup_employee_invitation_by_token_hash(TEXT) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON FUNCTION public.lookup_employee_invitation_by_token_hash(TEXT) FROM service_role;
  END IF;

  GRANT EXECUTE ON FUNCTION public.lookup_employee_invitation_by_token_hash(TEXT) TO hospitality_rls_enforced;
END $$;

COMMIT;
