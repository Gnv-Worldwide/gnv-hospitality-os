-- HOSPITALITY OS — Migration 022: Enterprise CEO, Manager, Employee Invitations, Ownership Transfers & Security Operations
--
-- SAFETY & DEPLOYMENT POLICY:
--   * Forward-only, transactional, idempotent DDL.
--   * Depends on Migrations 020 and 021.
--   * NOT executed automatically on Vercel deployment, cold start, or /api/health.
--   * Enforces strict fail-closed tenant RLS assigned exclusively to hospitality_rls_enforced.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'businesses' AND column_name = 'owner_user_id'
  ) THEN
    RAISE EXCEPTION 'Migration 022 requires Migration 020 (businesses.owner_user_id missing). Execute 020 first.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'branches' AND column_name = 'settings_json'
  ) THEN
    RAISE EXCEPTION 'Migration 022 requires Migration 021 (branches.settings_json missing). Execute 021 first.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist.';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.employee_invitations (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES public.branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES public.departments(id) ON DELETE SET NULL,
  delegated_branches_json TEXT NOT NULL DEFAULT '[]',
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  permissions_json TEXT NOT NULL DEFAULT '[]',
  permission_overrides_json TEXT NOT NULL DEFAULT '{"grants":[],"revokes":[]}',
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  invited_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  invited_by_name TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  revoked_at TEXT,
  revoked_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_employee_invitations_biz
  ON public.employee_invitations(business_id, status, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_invitations_active_email
  ON public.employee_invitations(business_id, LOWER(email))
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS public.ownership_transfers (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  from_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  to_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  to_employee_id TEXT NOT NULL REFERENCES public.employees(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending_acceptance' CHECK (status IN ('pending_acceptance', 'completed', 'cancelled', 'expired', 'locked')),
  reason TEXT NOT NULL DEFAULT '',
  verification_method TEXT NOT NULL DEFAULT 'password_and_otp',
  initiated_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  accepted_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  token_hash TEXT NOT NULL DEFAULT '',
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ownership_transfers_biz
  ON public.ownership_transfers(business_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ownership_transfers_pending
  ON public.ownership_transfers(business_id)
  WHERE status = 'pending_acceptance';

CREATE TABLE IF NOT EXISTS public.security_logs (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES public.branches(id) ON DELETE RESTRICT,
  employee_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  officer_name TEXT NOT NULL DEFAULT '',
  log_type TEXT NOT NULL DEFAULT 'gate_entry' CHECK (log_type IN ('gate_entry', 'visitor_check', 'patrol', 'incident', 'handover')),
  severity TEXT NOT NULL DEFAULT 'low' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  subject_name TEXT NOT NULL DEFAULT '',
  reference_code TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolved_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_security_logs_biz_branch
  ON public.security_logs(business_id, branch_id, created_at);

ALTER TABLE public.ownership_transfers
  ADD COLUMN IF NOT EXISTS failed_attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_audit_logs_biz_action_created
  ON public.audit_logs(business_id, action, created_at DESC);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['employee_invitations', 'ownership_transfers', 'security_logs']
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', tbl);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', tbl);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', tbl);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM service_role', tbl);
    END IF;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO hospitality_rls_enforced', tbl);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON public.%I FOR ALL TO hospitality_rls_enforced USING (business_id = NULLIF(current_setting(''app.current_business_id'', true), '''')) WITH CHECK (business_id = NULLIF(current_setting(''app.current_business_id'', true), ''''))',
      tbl,
      tbl
    );
  END LOOP;
END $$;

COMMIT;
