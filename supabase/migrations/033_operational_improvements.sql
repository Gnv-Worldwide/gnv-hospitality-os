-- HOSPITALITY OS — Migration 033: Major Operational Improvements, Beverage Catalogue,
-- Room Gallery Fields, Damaged Goods CEO Approval Workflow, Indexes & Cron Monitoring.
-- Preserves all existing businesses, users, financial records, RLS & audit immutability.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Global Food & Beverage Catalogue metadata columns
-- ---------------------------------------------------------------------------
ALTER TABLE public.global_food_catalogue
  ADD COLUMN IF NOT EXISTS brand TEXT NOT NULL DEFAULT '';
ALTER TABLE public.global_food_catalogue
  ADD COLUMN IF NOT EXISTS barcode TEXT NOT NULL DEFAULT '';
ALTER TABLE public.global_food_catalogue
  ADD COLUMN IF NOT EXISTS sku TEXT NOT NULL DEFAULT '';
ALTER TABLE public.global_food_catalogue
  ADD COLUMN IF NOT EXISTS size_label TEXT NOT NULL DEFAULT '';
ALTER TABLE public.global_food_catalogue
  ADD COLUMN IF NOT EXISTS bottle_volume_ml DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE public.global_food_catalogue
  ADD COLUMN IF NOT EXISTS serving_size_ml DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE public.global_food_catalogue
  ADD COLUMN IF NOT EXISTS available_sizes_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE public.global_food_catalogue
  ADD COLUMN IF NOT EXISTS is_fractional INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.global_food_catalogue
  ADD COLUMN IF NOT EXISTS abv DOUBLE PRECISION NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_global_catalogue_dept_cat
  ON public.global_food_catalogue(department_type, product_type, super_category, is_active);

-- ---------------------------------------------------------------------------
-- 2. Rooms, Room Categories & Tables metadata columns
-- ---------------------------------------------------------------------------
ALTER TABLE public.room_categories
  ADD COLUMN IF NOT EXISTS bed_type TEXT NOT NULL DEFAULT '';

ALTER TABLE public.rooms
  ADD COLUMN IF NOT EXISTS room_name TEXT NOT NULL DEFAULT '';
ALTER TABLE public.rooms
  ADD COLUMN IF NOT EXISTS bed_type TEXT NOT NULL DEFAULT '';
ALTER TABLE public.rooms
  ADD COLUMN IF NOT EXISTS max_occupancy INTEGER NOT NULL DEFAULT 2;
ALTER TABLE public.rooms
  ADD COLUMN IF NOT EXISTS facilities_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE public.rooms
  ADD COLUMN IF NOT EXISTS primary_image_url TEXT NOT NULL DEFAULT '';

ALTER TABLE public.tables
  ADD COLUMN IF NOT EXISTS department_id TEXT REFERENCES public.departments(id) ON DELETE SET NULL;

-- ---------------------------------------------------------------------------
-- 3. Damaged & Expired Goods Reporting + CEO Approval Table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.damaged_goods_reports (
  id TEXT PRIMARY KEY,
  report_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES public.branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES public.departments(id) ON DELETE SET NULL,
  product_id TEXT NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  product_name TEXT NOT NULL,
  product_category TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT 'pcs',
  quantity_damaged DOUBLE PRECISION NOT NULL CHECK(quantity_damaged > 0),
  original_qty DOUBLE PRECISION NOT NULL DEFAULT 0,
  adjusted_qty DOUBLE PRECISION,
  damage_reason TEXT NOT NULL CHECK(damage_reason IN ('damaged', 'expired', 'broken', 'contaminated', 'spoiled', 'wastage')),
  description TEXT NOT NULL DEFAULT '',
  photo_urls_json TEXT NOT NULL DEFAULT '[]',
  reported_by_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  reported_by_name TEXT NOT NULL,
  report_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
  reviewed_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_by_name TEXT NOT NULL DEFAULT '',
  reviewed_at TIMESTAMPTZ,
  approval_comment TEXT NOT NULL DEFAULT '',
  stock_movement_id TEXT REFERENCES public.stock_movements(id) ON DELETE SET NULL,
  client_tx_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_damaged_goods_biz_status
  ON public.damaged_goods_reports(business_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_damaged_goods_biz_branch
  ON public.damaged_goods_reports(business_id, branch_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_damaged_goods_biz_dept
  ON public.damaged_goods_reports(business_id, department_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_damaged_goods_client_tx_unique
  ON public.damaged_goods_reports(business_id, client_tx_id)
  WHERE client_tx_id IS NOT NULL AND client_tx_id != '';

REVOKE ALL ON TABLE public.damaged_goods_reports FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.damaged_goods_reports TO hospitality_rls_enforced;

ALTER TABLE public.damaged_goods_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.damaged_goods_reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_damaged_goods_reports ON public.damaged_goods_reports;
CREATE POLICY tenant_isolation_damaged_goods_reports
  ON public.damaged_goods_reports
  FOR ALL
  TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = current_setting('app.current_business_id', true)
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = current_setting('app.current_business_id', true)
    )
  );

-- ---------------------------------------------------------------------------
-- 4. Cron & Automation Execution Monitoring Table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cron_job_executions (
  id TEXT PRIMARY KEY,
  job_key TEXT NOT NULL,
  job_label TEXT NOT NULL DEFAULT '',
  schedule_expr TEXT NOT NULL DEFAULT '',
  trigger_source TEXT NOT NULL DEFAULT 'scheduled' CHECK(trigger_source IN ('scheduled', 'manual')),
  status TEXT NOT NULL CHECK(status IN ('running', 'succeeded', 'partial_failure', 'failed', 'skipped_locked')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  items_processed INTEGER NOT NULL DEFAULT 0,
  items_failed INTEGER NOT NULL DEFAULT 0,
  tenants_affected INTEGER NOT NULL DEFAULT 0,
  error_message TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  next_scheduled_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_cron_exec_key_started
  ON public.cron_job_executions(job_key, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_cron_exec_status_started
  ON public.cron_job_executions(status, started_at DESC);

REVOKE ALL ON TABLE public.cron_job_executions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cron_job_executions TO hospitality_rls_enforced;

ALTER TABLE public.cron_job_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cron_job_executions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS platform_admin_cron_job_executions ON public.cron_job_executions;
CREATE POLICY platform_admin_cron_job_executions
  ON public.cron_job_executions
  FOR ALL
  TO hospitality_rls_enforced
  USING (current_setting('app.is_platform_admin', true) = 'true')
  WITH CHECK (current_setting('app.is_platform_admin', true) = 'true');

-- ---------------------------------------------------------------------------
-- 5. Backend Query Performance Indexes
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_expenses_biz_branch_date
  ON public.expenses(business_id, branch_id, expense_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_expenses_biz_status
  ON public.expenses(business_id, status);
CREATE INDEX IF NOT EXISTS idx_expenses_biz_cashier_session
  ON public.expenses(business_id, cashier_session_id)
  WHERE cashier_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_biz_status_type_created
  ON public.payments(business_id, status, payment_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_branch_status
  ON public.payments(branch_id, status);
CREATE INDEX IF NOT EXISTS idx_payments_cashier_session
  ON public.payments(business_id, cashier_session_id)
  WHERE cashier_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_order_id
  ON public.payments(order_id)
  WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_reservation_id
  ON public.payments(reservation_id)
  WHERE reservation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_dept_orders_shift
  ON public.department_orders(shift_id);
CREATE INDEX IF NOT EXISTS idx_dept_orders_escalation
  ON public.department_orders(status, escalated_at, response_deadline_at);

CREATE INDEX IF NOT EXISTS idx_stock_movements_shift_product
  ON public.stock_movements(shift_id, product_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_biz_type_created
  ON public.stock_movements(business_id, movement_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_biz_dept_created
  ON public.stock_movements(business_id, department_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_recipes_biz
  ON public.recipes(business_id);
CREATE INDEX IF NOT EXISTS idx_recipes_ingredient
  ON public.recipes(ingredient_product_id);

CREATE INDEX IF NOT EXISTS idx_menu_publish_logs_biz_pub
  ON public.menu_publish_logs(business_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_special_override_items_ov
  ON public.special_menu_override_items(override_id);

CREATE INDEX IF NOT EXISTS idx_po_biz_branch_created
  ON public.purchase_orders(business_id, branch_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_poi_po_id
  ON public.purchase_order_items(purchase_order_id);
CREATE INDEX IF NOT EXISTS idx_suppliers_biz_name
  ON public.suppliers(business_id, name);

CREATE INDEX IF NOT EXISTS idx_products_biz_active_qty
  ON public.products(business_id, is_active, current_qty);
CREATE INDEX IF NOT EXISTS idx_products_biz_type_active
  ON public.products(business_id, product_type, is_active);

CREATE INDEX IF NOT EXISTS idx_notifications_biz_user_cat_created
  ON public.notifications(business_id, recipient_user_id, category, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sync_receipts_type_status_created
  ON public.sync_receipts(entity_type, status, created_at);
CREATE INDEX IF NOT EXISTS idx_email_campaigns_created
  ON public.email_campaigns(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reservations_biz_created
  ON public.reservations(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_shifts_status_close
  ON public.shifts(status, scheduled_close_at);

-- ---------------------------------------------------------------------------
-- 6. Dedicated CEO Birthday Profiles, Preferences & Automated Greetings (Idempotent)
--    Keeps CEO date_of_birth isolated from public.users and ordinary staff access.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ceo_birthday_profiles (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  date_of_birth TEXT NOT NULL DEFAULT '',
  birthday_greetings_enabled INTEGER NOT NULL DEFAULT 1 CHECK(birthday_greetings_enabled IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP::text,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP::text,
  UNIQUE(business_id, user_id),
  UNIQUE(user_id)
);

CREATE INDEX IF NOT EXISTS idx_ceo_birthday_profiles_dob_enabled
  ON public.ceo_birthday_profiles(birthday_greetings_enabled, date_of_birth)
  WHERE date_of_birth != '' AND birthday_greetings_enabled = 1;

ALTER TABLE public.ceo_birthday_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ceo_birthday_profiles FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ceo_birthday_profiles FROM PUBLIC, anon, authenticated, service_role;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hos_app_pool') THEN
    REVOKE ALL ON TABLE public.ceo_birthday_profiles FROM hos_app_pool;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ceo_birthday_profiles TO hospitality_rls_enforced;

DROP POLICY IF EXISTS ceo_self_birthday_profiles_isolation ON public.ceo_birthday_profiles;
CREATE POLICY ceo_self_birthday_profiles_isolation
  ON public.ceo_birthday_profiles
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
      AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
      AND EXISTS (
        SELECT 1
        FROM public.businesses b
        JOIN public.users u ON u.id = b.owner_user_id
        WHERE b.id = ceo_birthday_profiles.business_id
          AND u.id = ceo_birthday_profiles.user_id
          AND u.portal_type = 'ceo'
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
      AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
      AND EXISTS (
        SELECT 1
        FROM public.businesses b
        JOIN public.users u ON u.id = b.owner_user_id
        WHERE b.id = ceo_birthday_profiles.business_id
          AND u.id = ceo_birthday_profiles.user_id
          AND u.portal_type = 'ceo'
      )
    )
  );

CREATE TABLE IF NOT EXISTS public.ceo_birthday_greetings (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  celebration_year INTEGER NOT NULL,
  celebration_date TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  recipient_name TEXT NOT NULL DEFAULT '',
  business_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'processing'
    CHECK(status IN ('processing', 'sent', 'retrying', 'failed', 'skipped')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at TEXT,
  lease_token TEXT NOT NULL DEFAULT '',
  lease_expires_at TEXT,
  provider TEXT NOT NULL DEFAULT '',
  provider_message_id TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  scheduled_for_lagos_at TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP::text,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP::text,
  UNIQUE(business_id, user_id, celebration_year)
);

CREATE INDEX IF NOT EXISTS idx_ceo_birthday_greetings_year_status
  ON public.ceo_birthday_greetings(celebration_year, status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_ceo_birthday_greetings_biz_year
  ON public.ceo_birthday_greetings(business_id, celebration_year);

ALTER TABLE public.ceo_birthday_greetings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ceo_birthday_greetings FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ceo_birthday_greetings FROM PUBLIC, anon, authenticated, service_role;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hos_app_pool') THEN
    REVOKE ALL ON TABLE public.ceo_birthday_greetings FROM hos_app_pool;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ceo_birthday_greetings TO hospitality_rls_enforced;

DROP POLICY IF EXISTS tenant_isolation_ceo_birthday_greetings ON public.ceo_birthday_greetings;
CREATE POLICY tenant_isolation_ceo_birthday_greetings
  ON public.ceo_birthday_greetings
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
  );

CREATE OR REPLACE FUNCTION public.public_opt_out_ceo_birthday_by_token(p_token TEXT)
RETURNS TABLE (
  business_id TEXT,
  user_id TEXT,
  email TEXT,
  recipient_name TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_tok TEXT;
  v_now TEXT := pg_catalog.to_char(pg_catalog.timezone('UTC', pg_catalog.now()), 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
BEGIN
  v_tok := NULLIF(pg_catalog.btrim(COALESCE(p_token, '')), '');
  IF v_tok IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  WITH target AS (
    SELECT b.id AS biz_id, b.owner_user_id AS owner_id, c.email AS contact_email, c.recipient_name AS contact_name
    FROM public.business_email_contacts c
    JOIN public.businesses b ON b.id = c.business_id
    JOIN public.users u ON u.id = b.owner_user_id
    WHERE c.unsubscribe_token = v_tok
      AND u.portal_type = 'ceo'
      AND (c.is_primary = 1 OR pg_catalog.lower(u.email) = pg_catalog.lower(c.email))
    LIMIT 1
  ),
  upd AS (
    UPDATE public.ceo_birthday_profiles p
    SET birthday_greetings_enabled = 0,
        updated_at = v_now
    FROM target t
    WHERE p.business_id = t.biz_id
      AND p.user_id = t.owner_id
    RETURNING p.business_id, p.user_id, t.contact_email, t.contact_name
  )
  SELECT upd.business_id, upd.user_id, upd.contact_email, upd.contact_name FROM upd;
END;
$$;

REVOKE ALL ON FUNCTION public.public_opt_out_ceo_birthday_by_token(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hos_app_pool') THEN
    GRANT EXECUTE ON FUNCTION public.public_opt_out_ceo_birthday_by_token(TEXT) TO hos_app_pool;
  END IF;
END $$;

COMMIT;
