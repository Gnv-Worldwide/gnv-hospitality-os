-- HOSPITALITY OS — Migration 021: Enterprise Branch Management Lifecycle, Settings & Assignment Metadata
--
-- SAFETY & DEPLOYMENT POLICY:
--   * Forward-only, transactional, idempotent DDL.
--   * Depends on Migration 020 having already established branches.status, sync triggers, and protected FKs.
--   * NOT executed automatically on Vercel deployment, cold start, or /api/health.
--   * Never alters or weakens audit_logs immutability, historical RESTRICT FKs, or strict tenant RLS.
--
-- =============================================================================
-- PRE-FLIGHT READ-ONLY CHECK (RUN MANUALLY BEFORE EXECUTING THIS MIGRATION):
--   1. Confirm Migration 020 objects exist:
--      SELECT column_name FROM information_schema.columns
--      WHERE table_schema = 'public' AND table_name = 'branches' AND column_name = 'status';
--      SELECT tgname FROM pg_trigger
--      WHERE tgrelid = 'public.branches'::regclass AND tgname = 'trg_branches_sync_status_active';
-- =============================================================================

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'branches' AND column_name = 'status'
  ) THEN
    RAISE EXCEPTION 'Migration 021 requires Migration 020 (branches.status missing). Execute 020 first.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist.';
  END IF;
END $$;

ALTER TABLE public.branches
  ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS operating_hours TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS manager_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS settings_json TEXT NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS reopened_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reopened_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS archive_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS archived_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_branches_biz_occupied_slots
  ON public.branches(business_id)
  WHERE status IN ('active', 'temporarily_closed');

CREATE INDEX IF NOT EXISTS idx_branches_manager_user
  ON public.branches(manager_user_id)
  WHERE manager_user_id IS NOT NULL;

COMMIT;

-- =============================================================================
-- POST-MIGRATION VERIFICATION QUERIES:
--   SELECT column_name FROM information_schema.columns
--   WHERE table_schema = 'public' AND table_name = 'branches'
--     AND column_name IN (
--       'email', 'description', 'operating_hours', 'manager_user_id',
--       'settings_json', 'reopened_at', 'reopened_by_user_id', 'archive_reason', 'archived_by_user_id'
--     );
--   SELECT indexname FROM pg_indexes
--   WHERE schemaname = 'public' AND tablename = 'branches'
--     AND indexname IN ('idx_branches_biz_occupied_slots', 'idx_branches_manager_user');
--
-- SAFE ROLLBACK LIMITATION & PROCEDURE:
--   * Dropping branch lifecycle/metadata columns is NOT performed automatically because businesses may have
--     recorded manager assignments, reopening metadata, or archive reasons.
--   * Safe index-only rollback:
--       BEGIN;
--       DROP INDEX IF EXISTS public.idx_branches_biz_occupied_slots;
--       DROP INDEX IF EXISTS public.idx_branches_manager_user;
--       COMMIT;
-- =============================================================================
