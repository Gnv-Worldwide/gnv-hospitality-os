-- HOSPITALITY OS — Migration 020: Enterprise Organisational Lifecycle, Single-Owner Governance,
-- Historical Foreign-Key Protection & Immutable Audit Trail
--
-- SAFETY & DEPLOYMENT POLICY:
--   * Forward-only, transactional, idempotent DDL.
--   * NOT executed automatically on Vercel deployment, cold start, /api/health, or Super Admin load.
--   * Must be executed manually/controlledly via DIRECT_URL after running Pre-Flight Verification #1.
--   * Never alters or deletes existing businesses, branches, departments, employees, subscriptions, or audit history.
--
-- =============================================================================
-- PRE-FLIGHT READ-ONLY CHECK (RUN MANUALLY BEFORE EXECUTING THIS MIGRATION):
--   1. Inspect ownership anomalies (businesses with 0 or >1 CEO/owner accounts or portal_type mismatch):
--      SELECT b.id, b.name,
--             COUNT(e.id) FILTER (WHERE e.role = 'ceo' OR u.portal_type = 'ceo') AS ceo_link_count,
--             STRING_AGG(e.user_id || ':' || e.role || '/' || u.portal_type, ', ' ORDER BY e.hired_at)
--               FILTER (WHERE e.role = 'ceo' OR u.portal_type = 'ceo') AS ceo_records
--      FROM public.businesses b
--      LEFT JOIN public.employees e ON e.business_id = b.id
--      LEFT JOIN public.users u ON u.id = e.user_id
--      GROUP BY b.id, b.name
--      HAVING COUNT(e.id) FILTER (WHERE e.role = 'ceo' OR u.portal_type = 'ceo') <> 1
--          OR COUNT(e.id) FILTER (WHERE e.role = 'ceo' AND u.portal_type = 'ceo') <> 1;
--
--   2. Verify no active business_owned riders are missing an employees link:
--      SELECT r.id, r.business_id, r.user_id, r.full_name, r.account_status
--      FROM public.riders r
--      WHERE r.rider_type = 'business_owned'
--        AND (r.user_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.user_id = r.user_id));
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Business Authoritative Owner Column & Strict Pre-Index Anomaly Gate
-- -----------------------------------------------------------------------------
ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS owner_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL;

DO $$
DECLARE
  anomaly_summary TEXT;
BEGIN
  SELECT STRING_AGG(
    format('%s (%s): count=%s [%s]', sub.id, sub.name, sub.ceo_link_count, COALESCE(sub.details, 'none')),
    '; '
  )
  INTO anomaly_summary
  FROM (
    SELECT b.id,
           b.name,
           COUNT(e.id) FILTER (WHERE e.role = 'ceo' OR u.portal_type = 'ceo') AS ceo_link_count,
           STRING_AGG(
             COALESCE(e.user_id, 'NULL') || ':' || COALESCE(e.role, 'NULL') || '/' || COALESCE(u.portal_type, 'NULL'),
             ', ' ORDER BY e.hired_at ASC
           ) FILTER (WHERE e.role = 'ceo' OR u.portal_type = 'ceo') AS details
    FROM public.businesses b
    LEFT JOIN public.employees e ON e.business_id = b.id
    LEFT JOIN public.users u ON u.id = e.user_id
    GROUP BY b.id, b.name
    HAVING COUNT(e.id) FILTER (WHERE e.role = 'ceo' OR u.portal_type = 'ceo') <> 1
        OR COUNT(e.id) FILTER (WHERE e.role = 'ceo' AND u.portal_type = 'ceo') <> 1
  ) sub;

  IF anomaly_summary IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 020 aborted safely: unresolved business CEO/owner anomalies must be reconciled manually before creating owner constraints -> %', anomaly_summary;
  END IF;
END $$;

UPDATE public.businesses b
SET owner_user_id = sub.user_id
FROM (
  SELECT e.business_id, e.user_id
  FROM public.employees e
  JOIN public.users u ON u.id = e.user_id
  WHERE e.role = 'ceo' AND u.portal_type = 'ceo'
) sub
WHERE b.id = sub.business_id
  AND (b.owner_user_id IS NULL OR b.owner_user_id <> sub.user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_one_ceo_per_business
  ON public.employees(business_id)
  WHERE role = 'ceo';

CREATE INDEX IF NOT EXISTS idx_businesses_owner_user
  ON public.businesses(owner_user_id)
  WHERE owner_user_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 2. Branch Lifecycle Schema & is_active Sync Guarantee
-- -----------------------------------------------------------------------------
ALTER TABLE public.branches
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.branches'::regclass AND conname = 'branches_status_check'
  ) THEN
    ALTER TABLE public.branches
      ADD CONSTRAINT branches_status_check
      CHECK (status IN ('active', 'temporarily_closed', 'archived'));
  END IF;
END $$;

ALTER TABLE public.branches
  ADD COLUMN IF NOT EXISTS closed_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS closed_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE public.branches
SET status = CASE WHEN is_active = 1 THEN 'active' ELSE 'temporarily_closed' END
WHERE is_active = 0 AND status = 'active';

CREATE OR REPLACE FUNCTION public.sync_branch_status_active_flag()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.is_active = 0 AND NEW.status = 'active' THEN
      NEW.status := 'temporarily_closed';
    END IF;
    NEW.is_active := CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END;
  ELSE
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      NEW.is_active := CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END;
    ELSIF NEW.is_active IS DISTINCT FROM OLD.is_active THEN
      IF NEW.is_active = 1 THEN
        NEW.status := 'active';
      ELSIF NEW.status = 'active' THEN
        NEW.status := 'temporarily_closed';
      END IF;
    END IF;
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_branches_sync_status_active ON public.branches;
CREATE TRIGGER trg_branches_sync_status_active
  BEFORE INSERT OR UPDATE ON public.branches
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_branch_status_active_flag();

CREATE INDEX IF NOT EXISTS idx_branches_biz_active_count
  ON public.branches(business_id)
  WHERE status = 'active';

-- -----------------------------------------------------------------------------
-- 3. Department Lifecycle Schema & is_active Sync Guarantee
-- -----------------------------------------------------------------------------
ALTER TABLE public.departments
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.departments'::regclass AND conname = 'departments_status_check'
  ) THEN
    ALTER TABLE public.departments
      ADD CONSTRAINT departments_status_check
      CHECK (status IN ('active', 'inactive', 'archived'));
  END IF;
END $$;

ALTER TABLE public.departments
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archived_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE public.departments
SET status = CASE WHEN is_active = 1 THEN 'active' ELSE 'inactive' END
WHERE is_active = 0 AND status = 'active';

CREATE OR REPLACE FUNCTION public.sync_department_status_active_flag()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.is_active = 0 AND NEW.status = 'active' THEN
      NEW.status := 'inactive';
    END IF;
    NEW.is_active := CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END;
  ELSE
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      NEW.is_active := CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END;
    ELSIF NEW.is_active IS DISTINCT FROM OLD.is_active THEN
      IF NEW.is_active = 1 THEN
        NEW.status := 'active';
      ELSIF NEW.status = 'active' THEN
        NEW.status := 'inactive';
      END IF;
    END IF;
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_departments_sync_status_active ON public.departments;
CREATE TRIGGER trg_departments_sync_status_active
  BEFORE INSERT OR UPDATE ON public.departments
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_department_status_active_flag();

CREATE INDEX IF NOT EXISTS idx_departments_biz_active
  ON public.departments(business_id, branch_id)
  WHERE status = 'active';

-- -----------------------------------------------------------------------------
-- 4. Employee Archival & Delegation Metadata Columns
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  chk RECORD;
BEGIN
  FOR chk IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.employees'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.employees DROP CONSTRAINT %I', chk.conname);
  END LOOP;

  ALTER TABLE public.employees
    ADD CONSTRAINT employees_status_check
    CHECK (status IN ('active', 'suspended', 'terminated', 'archived'));
END $$;

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archived_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS delegated_branches_json TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS permission_overrides_json TEXT NOT NULL DEFAULT '{"grants":[],"revokes":[]}',
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_employees_biz_status_role
  ON public.employees(business_id, status, role)
  WHERE status = 'active';

-- -----------------------------------------------------------------------------
-- 5. Foreign-Key Cascade Protection (Explicit Enumeration Only)
--    Converts ON DELETE CASCADE -> ON DELETE RESTRICT on operational/financial/org tables
--    while preserving exact original ON UPDATE behaviour and deferrability flags.
--    Legitimate schedule config cascades (meal_periods, menu_schedules, special_menu_overrides)
--    and nullable SET NULL history FKs (audit_logs, loss_prevention_alerts, payroll_runs, etc.)
--    are intentionally preserved.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  target RECORD;
  fk RECORD;
  on_update_sql TEXT;
  defer_sql TEXT;
  val_sql TEXT;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      -- Dependent tables referencing public.branches(id)
      ('departments', 'branch_id', 'branches'),
      ('employees', 'branch_id', 'branches'),
      ('tables', 'branch_id', 'branches'),
      ('room_categories', 'branch_id', 'branches'),
      ('rooms', 'branch_id', 'branches'),
      ('reservations', 'branch_id', 'branches'),
      ('products', 'branch_id', 'branches'),
      ('purchase_orders', 'branch_id', 'branches'),
      ('shifts', 'branch_id', 'branches'),
      ('stock_movements', 'branch_id', 'branches'),
      ('orders', 'branch_id', 'branches'),
      ('department_orders', 'branch_id', 'branches'),
      ('payments', 'branch_id', 'branches'),
      ('expenses', 'branch_id', 'branches'),
      ('daily_closing_reports', 'branch_id', 'branches'),
      ('customer_folios', 'branch_id', 'branches'),
      ('folio_charges', 'branch_id', 'branches'),
      ('bank_transfer_submissions', 'branch_id', 'branches'),
      ('cashier_sessions', 'branch_id', 'branches'),
      ('stock_count_audits', 'branch_id', 'branches'),
      ('approval_requests', 'branch_id', 'branches'),
      ('delivery_zones', 'branch_id', 'branches'),
      ('deliveries', 'branch_id', 'branches'),
      ('rider_cash_ledger', 'branch_id', 'branches'),
      ('purchase_requests', 'branch_id', 'branches'),
      ('supplier_invoices', 'branch_id', 'branches'),
      ('employee_attendance', 'branch_id', 'branches'),
      ('employee_shift_schedules', 'branch_id', 'branches'),
      ('housekeeping_tasks', 'branch_id', 'branches'),
      ('maintenance_requests', 'branch_id', 'branches'),
      ('room_seasonal_rates', 'branch_id', 'branches'),
      -- Dependent tables referencing public.departments(id)
      ('product_categories', 'department_id', 'departments'),
      ('products', 'department_id', 'departments'),
      ('purchase_orders', 'department_id', 'departments'),
      ('shifts', 'department_id', 'departments'),
      ('stock_movements', 'department_id', 'departments'),
      ('department_orders', 'department_id', 'departments'),
      ('daily_closing_reports', 'department_id', 'departments'),
      ('folio_charges', 'department_id', 'departments'),
      ('cashier_sessions', 'department_id', 'departments'),
      ('stock_count_audits', 'department_id', 'departments')
    ) AS t(tbl_name, col_name, parent_name)
  LOOP
    SELECT c.oid,
           c.conname,
           c.confdeltype,
           c.confupdtype,
           c.condeferrable,
           c.condeferred,
           c.convalidated
    INTO fk
    FROM pg_constraint c
    JOIN pg_class child ON child.oid = c.conrelid
    JOIN pg_namespace child_ns ON child_ns.oid = child.relnamespace
    JOIN pg_class parent ON parent.oid = c.confrelid
    JOIN pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
    JOIN pg_attribute att ON att.attrelid = child.oid AND att.attnum = c.conkey[1]
    WHERE c.contype = 'f'
      AND array_length(c.conkey, 1) = 1
      AND child_ns.nspname = 'public'
      AND parent_ns.nspname = 'public'
      AND child.relname = target.tbl_name
      AND parent.relname = target.parent_name
      AND att.attname = target.col_name
    LIMIT 1;

    IF FOUND AND fk.confdeltype = 'c' THEN
      on_update_sql := CASE fk.confupdtype
        WHEN 'r' THEN 'ON UPDATE RESTRICT'
        WHEN 'c' THEN 'ON UPDATE CASCADE'
        WHEN 'n' THEN 'ON UPDATE SET NULL'
        WHEN 'd' THEN 'ON UPDATE SET DEFAULT'
        ELSE 'ON UPDATE NO ACTION'
      END;

      defer_sql := CASE
        WHEN fk.condeferrable AND fk.condeferred THEN 'DEFERRABLE INITIALLY DEFERRED'
        WHEN fk.condeferrable THEN 'DEFERRABLE INITIALLY IMMEDIATE'
        ELSE 'NOT DEFERRABLE'
      END;

      val_sql := CASE WHEN fk.convalidated THEN '' ELSE ' NOT VALID' END;

      EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', target.tbl_name, fk.conname);
      EXECUTE format(
        'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.%I(id) ON DELETE RESTRICT %s %s%s',
        target.tbl_name,
        fk.conname,
        target.col_name,
        target.parent_name,
        on_update_sql,
        defer_sql,
        val_sql
      );
    END IF;
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 6. Immutable Audit Log Protection & Strict Fail-Closed RLS Policy
--    No IS NULL or empty-string tenant bypass allowed.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are immutable and cannot be modified or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON public.audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_audit_log_mutation();

REVOKE ALL ON TABLE public.audit_logs FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.audit_logs FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.audit_logs FROM authenticated;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist; run migration 008 before 020.';
  END IF;
END $$;

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.audit_logs FROM hospitality_rls_enforced;
GRANT SELECT, INSERT ON TABLE public.audit_logs TO hospitality_rls_enforced;

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_audit_logs ON public.audit_logs;
CREATE POLICY tenant_isolation_audit_logs ON public.audit_logs
  FOR ALL
  TO hospitality_rls_enforced
  USING (
    business_id = NULLIF(current_setting('app.current_business_id', true), '')
  )
  WITH CHECK (
    business_id = NULLIF(current_setting('app.current_business_id', true), '')
  );

CREATE INDEX IF NOT EXISTS idx_audit_logs_biz_action_created
  ON public.audit_logs(business_id, action, created_at DESC);

COMMIT;

-- =============================================================================
-- POST-MIGRATION VERIFICATION QUERIES (RUN READ-ONLY AFTER EXECUTING 020):
--   1. Confirm every business has owner_user_id set and single CEO constraint exists:
--      SELECT COUNT(*) AS missing_owners FROM public.businesses WHERE owner_user_id IS NULL;
--      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_employees_one_ceo_per_business';
--   2. Confirm ZERO unsafe ON DELETE CASCADE remain on the 40 protected historical/org FKs
--      (while meal_periods, menu_schedules, special_menu_overrides retain CASCADE):
--      SELECT child.relname AS child_table, parent.relname AS parent_table, c.confdeltype, c.confupdtype, c.condeferrable
--      FROM pg_constraint c
--      JOIN pg_class child ON child.oid = c.conrelid
--      JOIN pg_class parent ON parent.oid = c.confrelid
--      WHERE c.contype = 'f' AND parent.relname IN ('branches', 'departments')
--      ORDER BY parent.relname, child.relname;
--   3. Confirm audit_logs immutability trigger and strict RLS policy + grants:
--      SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.audit_logs'::regclass AND NOT tgisinternal;
--      SELECT policyname, roles::text[], qual, with_check FROM pg_policies WHERE tablename = 'audit_logs';
--      SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_name = 'audit_logs';
--
-- SAFE ROLLBACK PROCEDURE (PRESERVES AUDIT HISTORY & KEEPS ON DELETE RESTRICT SAFETY):
--   BEGIN;
--   DROP TRIGGER IF EXISTS trg_branches_sync_status_active ON public.branches;
--   DROP FUNCTION IF EXISTS public.sync_branch_status_active_flag();
--   DROP TRIGGER IF EXISTS trg_departments_sync_status_active ON public.departments;
--   DROP FUNCTION IF EXISTS public.sync_department_status_active_flag();
--   DROP INDEX IF EXISTS public.idx_employees_one_ceo_per_business;
--   DROP INDEX IF EXISTS public.idx_employees_biz_status_role;
--   DROP INDEX IF EXISTS public.idx_branches_biz_active_count;
--   DROP INDEX IF EXISTS public.idx_departments_biz_active;
--   DROP INDEX IF EXISTS public.idx_businesses_owner_user;
--   -- NOTE: Keep trg_audit_logs_immutable and ON DELETE RESTRICT constraints intact
--   --       so audit logs and historical financial/operational records are NEVER placed at risk.
--   COMMIT;
-- =============================================================================
