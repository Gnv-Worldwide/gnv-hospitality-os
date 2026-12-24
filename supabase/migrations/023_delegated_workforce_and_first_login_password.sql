-- HOSPITALITY OS — Migration 023: Delegated Workforce Recruitment & Forced First-Login Password Activation
--
-- SAFETY & DEPLOYMENT POLICY:
--   * Forward-only, transactional, idempotent DDL.
--   * Depends on Migration 022 (employee_invitations, hospitality_rls_enforced).
--   * NOT executed automatically on Vercel deployment, cold start, or /api/health.
--   * Preserves all existing users, employees, businesses, subscriptions, and audit records.
--   * Existing users retain must_change_password = 0 so active owners/staff are never locked out.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.employee_invitations') IS NULL THEN
    RAISE EXCEPTION 'Migration 023 requires Migration 022 (public.employee_invitations missing). Execute 022 first.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist.';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. First-login temporary password enforcement columns on public.users
-- -----------------------------------------------------------------------------
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS must_change_password INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.users') AND conname = 'users_must_change_password_check'
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT users_must_change_password_check
      CHECK (must_change_password IN (0, 1));
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Recruitment attribution & activation timestamp on public.employees
-- -----------------------------------------------------------------------------
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS created_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ;

UPDATE public.employees
SET activated_at = COALESCE(activated_at, hired_at)
WHERE activated_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_employees_created_by_user
  ON public.employees(business_id, created_by_user_id)
  WHERE created_by_user_id IS NOT NULL;

COMMIT;

-- =============================================================================
-- POST-MIGRATION VERIFICATION QUERIES (READ-ONLY):
--   SELECT column_name, data_type, is_nullable, column_default
--   FROM information_schema.columns
--   WHERE table_schema = 'public'
--     AND (
--       (table_name = 'users' AND column_name IN ('must_change_password', 'password_changed_at')) OR
--       (table_name = 'employees' AND column_name IN ('created_by_user_id', 'activated_at'))
--     )
--   ORDER BY table_name, column_name;
--   SELECT indexname FROM pg_indexes
--   WHERE schemaname = 'public' AND indexname = 'idx_employees_created_by_user';
-- =============================================================================
