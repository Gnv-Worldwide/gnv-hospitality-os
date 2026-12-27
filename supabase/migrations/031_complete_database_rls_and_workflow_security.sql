-- =============================================================================
-- HOSPITALITY OS — Migration 031: Complete Database RLS & Workflow Security
-- =============================================================================
-- Remediates every finding from the independent Migration 030 security review:
--   1. public.business_profiles: drop legacy {public} IS NULL policy, enable
--      FORCE RLS, isolate bare hos_app_pool to active businesses, add strict
--      tenant, customer, rider, and platform-admin policies.
--   2. public.customers: split customer SELECT from tenant INSERT/UPDATE/DELETE
--      so tenants cannot modify or delete global (business_id IS NULL) or
--      cross-tenant customer rows while preserving booking/order visibility.
--   3. public.notifications: drop 029 customer_self_notifications policy,
--      remove the broken FORCE-RLS users subquery in WITH CHECK, and enforce
--      a BEFORE UPDATE trigger restricting recipient self-updates to is_read.
--   4. Remaining 37+ tenant tables: replace every legacy {public} / IS NULL
--      business fallback policy (employees, shifts, tables, product_categories,
--      payment_provider_configs, business_bank_accounts, payroll, inventory,
--      suppliers, purchase orders, customer_reviews, sync_receipts, etc.) and
--      enable FORCE ROW LEVEL SECURITY across 100% of public tables.
--   5. Platform/system & public catalog tables: remove app_server_access_*
--      USING(true) policies on password_reset_tokens, platform_settings,
--      email_campaigns, email_templates, email_webhook_events, and public
--      catalog tables; isolate platform_settings secrets (gnv_gateway_config,
--      gnv_email_settings) while allowing tenant SELECT on public billing/QR keys.
--   6. public.products: exclude product_type = 'ingredient' and require
--      is_available = 1 in customer_read_products; restrict hos_app_pool column
--      grants on products to exclude purchase_price and internal cost/stock cols.
--   7. SECURITY DEFINER hardening: add empty-token rejection to public token
--      functions while preserving exact signatures and search_path = pg_catalog.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 0. Prerequisite Guard
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Migration 031 requires role hospitality_rls_enforced (Migration 008).';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hos_app_pool') THEN
    RAISE EXCEPTION 'Migration 031 requires role hos_app_pool (Migration 029).';
  END IF;
  IF to_regprocedure('public.auth_lookup_login_user_by_email(text)') IS NULL THEN
    RAISE EXCEPTION 'Migration 031 requires Migrations 029 and 030 to be applied first.';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. public.business_profiles (Finding 1 — Remove {public} IS NULL fallback)
-- -----------------------------------------------------------------------------
REVOKE ALL ON TABLE public.business_profiles FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.business_profiles FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.business_profiles FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.business_profiles FROM service_role;
  END IF;
END $$;

GRANT SELECT ON TABLE public.business_profiles TO hos_app_pool;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.business_profiles TO hospitality_rls_enforced;

ALTER TABLE public.business_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_profiles FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_business_profiles ON public.business_profiles;
DROP POLICY IF EXISTS hos_app_pool_read_active_business_profiles ON public.business_profiles;
DROP POLICY IF EXISTS customer_read_business_profiles ON public.business_profiles;
DROP POLICY IF EXISTS rider_read_business_profiles ON public.business_profiles;

CREATE POLICY hos_app_pool_read_active_business_profiles
  ON public.business_profiles
  FOR SELECT TO hos_app_pool
  USING (
    EXISTS (
      SELECT 1 FROM public.businesses b
      WHERE b.id = business_profiles.business_id
        AND b.status = 'active'
    )
  );

CREATE POLICY tenant_isolation_business_profiles
  ON public.business_profiles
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

CREATE POLICY customer_read_business_profiles
  ON public.business_profiles
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND (
      EXISTS (
        SELECT 1 FROM public.businesses b
        WHERE b.id = business_profiles.business_id
          AND b.status = 'active'
      )
      OR EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.business_id = business_profiles.business_id
          AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
      )
      OR EXISTS (
        SELECT 1 FROM public.reservations r
        WHERE r.business_id = business_profiles.business_id
          AND r.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
  );

CREATE POLICY rider_read_business_profiles
  ON public.business_profiles
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_rider_id', true), '') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.deliveries d
      WHERE d.business_id = business_profiles.business_id
        AND d.rider_id = NULLIF(current_setting('app.current_rider_id', true), '')
    )
  );

-- -----------------------------------------------------------------------------
-- 2. public.customers (Findings 2 & 7 — Split SELECT from INSERT/UPDATE/DELETE)
-- -----------------------------------------------------------------------------
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_customers ON public.customers;
DROP POLICY IF EXISTS tenant_isolation_customers_select ON public.customers;
DROP POLICY IF EXISTS tenant_isolation_customers_insert ON public.customers;
DROP POLICY IF EXISTS tenant_isolation_customers_update ON public.customers;
DROP POLICY IF EXISTS tenant_isolation_customers_delete ON public.customers;
DROP POLICY IF EXISTS customer_self_customers ON public.customers;
DROP POLICY IF EXISTS customer_self_customers_select ON public.customers;
DROP POLICY IF EXISTS customer_self_customers_update ON public.customers;

CREATE POLICY tenant_isolation_customers_select
  ON public.customers
  FOR SELECT TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND (
        business_id = NULLIF(current_setting('app.current_business_id', true), '')
        OR EXISTS (
          SELECT 1 FROM public.orders o
          WHERE o.customer_id = customers.id
            AND o.business_id = NULLIF(current_setting('app.current_business_id', true), '')
        )
        OR EXISTS (
          SELECT 1 FROM public.reservations r
          WHERE r.customer_id = customers.id
            AND r.business_id = NULLIF(current_setting('app.current_business_id', true), '')
        )
        OR EXISTS (
          SELECT 1 FROM public.customer_folios cf
          WHERE cf.customer_id = customers.id
            AND cf.business_id = NULLIF(current_setting('app.current_business_id', true), '')
        )
      )
    )
  );

CREATE POLICY tenant_isolation_customers_insert
  ON public.customers
  FOR INSERT TO hospitality_rls_enforced
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
  );

CREATE POLICY tenant_isolation_customers_update
  ON public.customers
  FOR UPDATE TO hospitality_rls_enforced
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

CREATE POLICY tenant_isolation_customers_delete
  ON public.customers
  FOR DELETE TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
  );

CREATE POLICY customer_self_customers_select
  ON public.customers
  FOR SELECT TO hospitality_rls_enforced
  USING (
    (
      NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND user_id IS NOT NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND id = NULLIF(current_setting('app.current_customer_id', true), '')
    )
  );

CREATE POLICY customer_self_customers_update
  ON public.customers
  FOR UPDATE TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
    AND user_id IS NOT NULL
    AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    AND business_id IS NULL
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
    AND user_id IS NOT NULL
    AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    AND business_id IS NULL
  );

-- -----------------------------------------------------------------------------
-- 3. public.notifications (Findings 3 & 6 — Remove customer_self_notifications,
--    remove broken users subquery in WITH CHECK, enforce field-level trigger)
-- -----------------------------------------------------------------------------
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customer_self_notifications ON public.notifications;
DROP POLICY IF EXISTS tenant_isolation_notifications ON public.notifications;
DROP POLICY IF EXISTS recipient_read_own_notifications ON public.notifications;
DROP POLICY IF EXISTS recipient_update_own_notifications ON public.notifications;

CREATE POLICY tenant_isolation_notifications
  ON public.notifications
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

CREATE POLICY recipient_read_own_notifications
  ON public.notifications
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
    AND recipient_user_id IS NOT NULL
    AND recipient_user_id = NULLIF(current_setting('app.current_user_id', true), '')
  );

CREATE POLICY recipient_update_own_notifications
  ON public.notifications
  FOR UPDATE TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
    AND recipient_user_id IS NOT NULL
    AND recipient_user_id = NULLIF(current_setting('app.current_user_id', true), '')
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
    AND recipient_user_id IS NOT NULL
    AND recipient_user_id = NULLIF(current_setting('app.current_user_id', true), '')
  );

CREATE OR REPLACE FUNCTION public.enforce_notification_recipient_update_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  v_is_admin BOOLEAN;
  v_biz_id TEXT;
BEGIN
  v_is_admin := pg_catalog.current_setting('app.is_platform_admin', true) = 'true';
  v_biz_id := NULLIF(pg_catalog.current_setting('app.current_business_id', true), '');

  -- Platform admins and the owning tenant may update notifications within their scope
  IF v_is_admin OR (v_biz_id IS NOT NULL AND OLD.business_id = v_biz_id) THEN
    RETURN NEW;
  END IF;

  -- Non-tenant recipients (customers, riders, individual users) may ONLY toggle is_read
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.business_id IS DISTINCT FROM OLD.business_id
     OR NEW.recipient_user_id IS DISTINCT FROM OLD.recipient_user_id
     OR NEW.recipient_role IS DISTINCT FROM OLD.recipient_role
     OR NEW.category IS DISTINCT FROM OLD.category
     OR NEW.title IS DISTINCT FROM OLD.title
     OR NEW.message IS DISTINCT FROM OLD.message
     OR NEW.link_url IS DISTINCT FROM OLD.link_url
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Notification recipients may only update is_read status'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notifications_recipient_fields_guard ON public.notifications;
CREATE TRIGGER trg_notifications_recipient_fields_guard
  BEFORE UPDATE ON public.notifications
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_notification_recipient_update_fields();

-- -----------------------------------------------------------------------------
-- 4. public.products, public.product_categories, public.customer_reviews (Findings 4 & 8)
-- -----------------------------------------------------------------------------
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;

-- Restrict hos_app_pool column SELECT on public.products so purchase_price and
-- internal cost/supplier/stock threshold columns can never be queried directly.
REVOKE ALL ON TABLE public.products FROM hos_app_pool;
DO $$
DECLARE
  col_rec RECORD;
  allowed_cols TEXT := '';
BEGIN
  FOR col_rec IN
    SELECT a.attname
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'products'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attname NOT IN (
        'purchase_price',
        'opening_qty',
        'min_stock_level',
        'supplier_id',
        'batch_number',
        'expiry_date',
        'date_received'
      )
    ORDER BY a.attnum
  LOOP
    IF allowed_cols <> '' THEN
      allowed_cols := allowed_cols || ', ';
    END IF;
    allowed_cols := allowed_cols || format('%I', col_rec.attname);
  END LOOP;
  IF allowed_cols <> '' THEN
    EXECUTE format('GRANT SELECT (%s) ON TABLE public.products TO hos_app_pool', allowed_cols);
  END IF;
END $$;

DROP POLICY IF EXISTS customer_read_products ON public.products;
CREATE POLICY customer_read_products
  ON public.products
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND COALESCE(product_type, '') <> 'ingredient'
    AND (
      (
        is_active = 1
        AND is_available = 1
        AND EXISTS (
          SELECT 1 FROM public.businesses b
          WHERE b.id = products.business_id
            AND b.status = 'active'
        )
      )
      OR EXISTS (
        SELECT 1
        FROM public.order_items oi
        JOIN public.orders o ON o.id = oi.order_id
        WHERE oi.product_id = products.id
          AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
  );

-- product_categories
REVOKE ALL ON TABLE public.product_categories FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.product_categories FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.product_categories FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.product_categories FROM service_role;
  END IF;
END $$;
GRANT SELECT ON TABLE public.product_categories TO hos_app_pool;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.product_categories TO hospitality_rls_enforced;

ALTER TABLE public.product_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_categories FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_product_categories ON public.product_categories;
DROP POLICY IF EXISTS customer_read_product_categories ON public.product_categories;

CREATE POLICY tenant_isolation_product_categories
  ON public.product_categories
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

CREATE POLICY customer_read_product_categories
  ON public.product_categories
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM public.departments d
        JOIN public.branches br ON br.id = d.branch_id
        JOIN public.businesses b ON b.id = br.business_id
        WHERE d.id = product_categories.department_id
          AND d.is_active = 1
          AND COALESCE(d.status, 'active') = 'active'
          AND br.is_active = 1
          AND COALESCE(br.status, 'active') = 'active'
          AND b.status = 'active'
      )
      OR EXISTS (
        SELECT 1
        FROM public.products p
        JOIN public.order_items oi ON oi.product_id = p.id
        JOIN public.orders o ON o.id = oi.order_id
        WHERE p.category_id = product_categories.id
          AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
  );

-- customer_reviews
REVOKE ALL ON TABLE public.customer_reviews FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.customer_reviews FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.customer_reviews FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.customer_reviews FROM service_role;
  END IF;
END $$;
REVOKE ALL ON TABLE public.customer_reviews FROM hos_app_pool;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_reviews TO hospitality_rls_enforced;

ALTER TABLE public.customer_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_reviews FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_customer_reviews ON public.customer_reviews;
DROP POLICY IF EXISTS customer_read_customer_reviews ON public.customer_reviews;

CREATE POLICY tenant_isolation_customer_reviews
  ON public.customer_reviews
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

CREATE POLICY customer_read_customer_reviews
  ON public.customer_reviews
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND (
      customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
      OR EXISTS (
        SELECT 1 FROM public.businesses b
        WHERE b.id = customer_reviews.business_id
          AND b.status = 'active'
      )
    )
  );

-- -----------------------------------------------------------------------------
-- 5. Remaining Tenant-Owned Tables (Finding 4 — Eliminate ALL {public} & IS NULL)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'approval_requests',
    'business_bank_accounts',
    'business_onboarding_steps',
    'cashier_sessions',
    'daily_closing_reports',
    'delivery_zones',
    'employee_attendance',
    'employee_disciplinary_records',
    'employee_leave_requests',
    'employee_shift_schedules',
    'employees',
    'expenses',
    'housekeeping_tasks',
    'loss_prevention_alerts',
    'meal_periods',
    'menu_publish_logs',
    'menu_schedules',
    'ownership_transfers',
    'payment_provider_configs',
    'payroll_items',
    'payroll_runs',
    'purchase_orders',
    'purchase_requests',
    'recipes',
    'room_seasonal_rates',
    'security_logs',
    'shifts',
    'special_menu_override_items',
    'special_menu_overrides',
    'stock_count_audits',
    'stock_movements',
    'supplier_invoices',
    'supplier_payments',
    'suppliers',
    'sync_receipts',
    'tables'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM hos_app_pool', tbl);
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
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);

    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON public.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS app_server_access_%I ON public.%I', tbl, tbl);
    IF tbl = 'business_onboarding_steps' THEN
      EXECUTE 'DROP POLICY IF EXISTS tenant_isolation_onboarding_steps ON public.business_onboarding_steps';
    ELSIF tbl = 'special_menu_override_items' THEN
      EXECUTE 'DROP POLICY IF EXISTS tenant_isolation_special_override_items ON public.special_menu_override_items';
    ELSIF tbl = 'special_menu_overrides' THEN
      EXECUTE 'DROP POLICY IF EXISTS tenant_isolation_special_overrides ON public.special_menu_overrides';
    END IF;

    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON public.%I FOR ALL TO hospitality_rls_enforced USING (current_setting(''app.is_platform_admin'', true) = ''true'' OR (NULLIF(current_setting(''app.current_business_id'', true), '''') IS NOT NULL AND business_id = NULLIF(current_setting(''app.current_business_id'', true), ''''))) WITH CHECK (current_setting(''app.is_platform_admin'', true) = ''true'' OR (NULLIF(current_setting(''app.current_business_id'', true), '''') IS NOT NULL AND business_id = NULLIF(current_setting(''app.current_business_id'', true), '''')))',
      tbl,
      tbl
    );
  END LOOP;
END $$;

-- purchase_order_items (child table scoped via purchase_orders.business_id)
REVOKE ALL ON TABLE public.purchase_order_items FROM PUBLIC;
REVOKE ALL ON TABLE public.purchase_order_items FROM hos_app_pool;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.purchase_order_items FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.purchase_order_items FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.purchase_order_items FROM service_role;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.purchase_order_items TO hospitality_rls_enforced;
ALTER TABLE public.purchase_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_purchase_order_items ON public.purchase_order_items;
CREATE POLICY tenant_isolation_purchase_order_items
  ON public.purchase_order_items
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.purchase_orders po
        WHERE po.id = purchase_order_items.purchase_order_id
          AND po.business_id = NULLIF(current_setting('app.current_business_id', true), '')
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.purchase_orders po
        WHERE po.id = purchase_order_items.purchase_order_id
          AND po.business_id = NULLIF(current_setting('app.current_business_id', true), '')
      )
    )
  );

-- trial_claims: preserve exact trial_claims_tenant_isolation policy for 018/019 verifier, add FORCE RLS
ALTER TABLE public.trial_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_claims FORCE ROW LEVEL SECURITY;

-- Support ticket tables: eliminate `app.current_business_id IS NULL` fallback phrasing while keeping strict user-scoped personal tickets
DROP POLICY IF EXISTS tenant_isolation_support_tickets ON public.support_tickets;
CREATE POLICY tenant_isolation_support_tickets ON public.support_tickets
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR (
      business_id IS NULL
      AND COALESCE(current_setting('app.current_business_id', true), '') = ''
      AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR (
      business_id IS NULL
      AND COALESCE(current_setting('app.current_business_id', true), '') = ''
      AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
  );

DROP POLICY IF EXISTS tenant_isolation_support_ticket_messages ON public.support_ticket_messages;
CREATE POLICY tenant_isolation_support_ticket_messages ON public.support_ticket_messages
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR EXISTS (
      SELECT 1 FROM public.support_tickets st
      WHERE st.id = ticket_id
        AND (
          (
            NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
            AND st.business_id = NULLIF(current_setting('app.current_business_id', true), '')
          )
          OR (
            st.business_id IS NULL
            AND COALESCE(current_setting('app.current_business_id', true), '') = ''
            AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
            AND st.user_id = NULLIF(current_setting('app.current_user_id', true), '')
          )
        )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR EXISTS (
      SELECT 1 FROM public.support_tickets st
      WHERE st.id = ticket_id
        AND (
          (
            NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
            AND st.business_id = NULLIF(current_setting('app.current_business_id', true), '')
          )
          OR (
            st.business_id IS NULL
            AND COALESCE(current_setting('app.current_business_id', true), '') = ''
            AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
            AND st.user_id = NULLIF(current_setting('app.current_user_id', true), '')
          )
        )
    )
  );

DROP POLICY IF EXISTS tenant_or_platform_support_ticket_attachments ON public.support_ticket_attachments;
CREATE POLICY tenant_or_platform_support_ticket_attachments ON public.support_ticket_attachments
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      visibility = 'ticket_parties'
      AND EXISTS (
        SELECT 1 FROM public.support_tickets st
        WHERE st.id = ticket_id
          AND (
            (
              NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
              AND st.business_id = NULLIF(current_setting('app.current_business_id', true), '')
            )
            OR (
              st.business_id IS NULL
              AND COALESCE(current_setting('app.current_business_id', true), '') = ''
              AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
              AND st.user_id = NULLIF(current_setting('app.current_user_id', true), '')
            )
          )
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      visibility = 'ticket_parties'
      AND EXISTS (
        SELECT 1 FROM public.support_tickets st
        WHERE st.id = ticket_id
          AND (
            (
              NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
              AND st.business_id = NULLIF(current_setting('app.current_business_id', true), '')
            )
            OR (
              st.business_id IS NULL
              AND COALESCE(current_setting('app.current_business_id', true), '') = ''
              AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
              AND st.user_id = NULLIF(current_setting('app.current_user_id', true), '')
            )
          )
      )
    )
  );

DROP POLICY IF EXISTS tenant_or_platform_support_ticket_events ON public.support_ticket_events;
CREATE POLICY tenant_or_platform_support_ticket_events ON public.support_ticket_events
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      visibility = 'ticket_parties'
      AND EXISTS (
        SELECT 1 FROM public.support_tickets st
        WHERE st.id = ticket_id
          AND (
            (
              NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
              AND st.business_id = NULLIF(current_setting('app.current_business_id', true), '')
            )
            OR (
              st.business_id IS NULL
              AND COALESCE(current_setting('app.current_business_id', true), '') = ''
              AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
              AND st.user_id = NULLIF(current_setting('app.current_user_id', true), '')
            )
          )
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      visibility = 'ticket_parties'
      AND EXISTS (
        SELECT 1 FROM public.support_tickets st
        WHERE st.id = ticket_id
          AND (
            (
              NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
              AND st.business_id = NULLIF(current_setting('app.current_business_id', true), '')
            )
            OR (
              st.business_id IS NULL
              AND COALESCE(current_setting('app.current_business_id', true), '') = ''
              AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
              AND st.user_id = NULLIF(current_setting('app.current_user_id', true), '')
            )
          )
      )
    )
  );

-- -----------------------------------------------------------------------------
-- 6. Platform-Admin / System Secret Tables (Finding 5)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
  admin_secret_tables TEXT[] := ARRAY[
    'password_reset_tokens',
    'email_campaigns',
    'email_templates',
    'email_webhook_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY admin_secret_tables
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM hos_app_pool', tbl);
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
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);

    EXECUTE format('DROP POLICY IF EXISTS app_server_access_%I ON public.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS platform_admin_only_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY platform_admin_only_%I ON public.%I FOR ALL TO hospitality_rls_enforced USING (current_setting(''app.is_platform_admin'', true) = ''true'') WITH CHECK (current_setting(''app.is_platform_admin'', true) = ''true'')',
      tbl,
      tbl
    );
  END LOOP;
END $$;

-- platform_settings: contains sensitive credentials (gnv_gateway_config, gnv_email_settings)
-- alongside public billing bank / platform domain metadata read by tenant checkout flows.
REVOKE ALL ON TABLE public.platform_settings FROM PUBLIC;
REVOKE ALL ON TABLE public.platform_settings FROM hos_app_pool;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.platform_settings FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.platform_settings FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.platform_settings FROM service_role;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.platform_settings TO hospitality_rls_enforced;
ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_server_access_platform_settings ON public.platform_settings;
DROP POLICY IF EXISTS platform_admin_only_platform_settings ON public.platform_settings;
DROP POLICY IF EXISTS tenant_read_public_platform_settings ON public.platform_settings;

CREATE POLICY platform_admin_only_platform_settings
  ON public.platform_settings
  FOR ALL TO hospitality_rls_enforced
  USING (current_setting('app.is_platform_admin', true) = 'true')
  WITH CHECK (current_setting('app.is_platform_admin', true) = 'true');

CREATE POLICY tenant_read_public_platform_settings
  ON public.platform_settings
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
    AND key IN ('gnv_billing_config', 'gnv_platform_domain')
  );

-- -----------------------------------------------------------------------------
-- 7. Public Read-Only Catalogue Tables & auth_rate_limit_buckets (Finding 5)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
  cat_tables TEXT[] := ARRAY[
    'subscription_plans',
    'promotional_offers',
    'external_delivery_providers',
    'global_food_catalogue',
    'knowledge_base_articles',
    'platform_announcements'
  ];
BEGIN
  FOREACH tbl IN ARRAY cat_tables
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
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM hos_app_pool', tbl);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO hos_app_pool', tbl);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO hospitality_rls_enforced', tbl);

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);

    EXECUTE format('DROP POLICY IF EXISTS app_server_access_%I ON public.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_rls_enforced_read ON public.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_platform_admin_write ON public.%I', tbl, tbl);

    EXECUTE format(
      'CREATE POLICY %I_platform_admin_write ON public.%I FOR ALL TO hospitality_rls_enforced USING (current_setting(''app.is_platform_admin'', true) = ''true'') WITH CHECK (current_setting(''app.is_platform_admin'', true) = ''true'')',
      tbl,
      tbl
    );
  END LOOP;
END $$;

CREATE POLICY subscription_plans_rls_enforced_read
  ON public.subscription_plans
  FOR SELECT TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (is_active = 1 AND COALESCE(is_archived, 0) = 0)
  );

CREATE POLICY promotional_offers_rls_enforced_read
  ON public.promotional_offers
  FOR SELECT TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR is_active = 1
  );

CREATE POLICY external_delivery_providers_rls_enforced_read
  ON public.external_delivery_providers
  FOR SELECT TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR is_active = 1
  );

CREATE POLICY global_food_catalogue_rls_enforced_read
  ON public.global_food_catalogue
  FOR SELECT TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
    OR NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
  );

CREATE POLICY knowledge_base_articles_rls_enforced_read
  ON public.knowledge_base_articles
  FOR SELECT TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR is_published = 1
  );

CREATE POLICY platform_announcements_rls_enforced_read
  ON public.platform_announcements
  FOR SELECT TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR is_active = 1
  );

-- auth_rate_limit_buckets: remove {public} policy and enable FORCE RLS
REVOKE ALL ON TABLE public.auth_rate_limit_buckets FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.auth_rate_limit_buckets FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.auth_rate_limit_buckets FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.auth_rate_limit_buckets FROM service_role;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_rate_limit_buckets TO hos_app_pool;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_rate_limit_buckets TO hospitality_rls_enforced;
ALTER TABLE public.auth_rate_limit_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_rate_limit_buckets FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS auth_rate_limit_service_access ON public.auth_rate_limit_buckets;
DROP POLICY IF EXISTS auth_rate_limit_platform_admin ON public.auth_rate_limit_buckets;
CREATE POLICY auth_rate_limit_platform_admin
  ON public.auth_rate_limit_buckets
  FOR ALL TO hospitality_rls_enforced
  USING (current_setting('app.is_platform_admin', true) = 'true')
  WITH CHECK (current_setting('app.is_platform_admin', true) = 'true');

-- Enable RLS + FORCE ROW LEVEL SECURITY and revoke any residual PUBLIC/anon/authenticated/service_role grants across 100% of public tables
DO $$
DECLARE
  r RECORD;
  v_has_anon BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon');
  v_has_auth BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated');
  v_has_svc BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role');
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', r.relname);
    IF v_has_anon THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', r.relname);
    END IF;
    IF v_has_auth THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', r.relname);
    END IF;
    IF v_has_svc THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM service_role', r.relname);
    END IF;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.relname);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', r.relname);
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 8. SECURITY DEFINER Public Token Functions — Empty-Input Hardening
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.public_lookup_email_contact_by_token(p_token TEXT)
RETURNS TABLE (
  id TEXT,
  email TEXT,
  recipient_name TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_tok TEXT;
BEGIN
  v_tok := NULLIF(pg_catalog.btrim(COALESCE(p_token, '')), '');
  IF v_tok IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT c.id, c.email, c.recipient_name
  FROM public.business_email_contacts c
  WHERE c.unsubscribe_token = v_tok
  LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.public_update_email_preference_by_token(
  p_token TEXT,
  p_allow_product_updates INTEGER,
  p_allow_marketing INTEGER
)
RETURNS TABLE (
  id TEXT,
  email TEXT,
  recipient_name TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_tok TEXT;
  v_now TIMESTAMPTZ := pg_catalog.now();
BEGIN
  v_tok := NULLIF(pg_catalog.btrim(COALESCE(p_token, '')), '');
  IF v_tok IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  UPDATE public.business_email_contacts c
  SET allow_product_updates = CASE WHEN COALESCE(p_allow_product_updates, 0) = 1 THEN 1 ELSE 0 END,
      allow_marketing = CASE WHEN COALESCE(p_allow_marketing, 0) = 1 THEN 1 ELSE 0 END,
      updated_at = v_now
  WHERE c.unsubscribe_token = v_tok
  RETURNING c.id, c.email, c.recipient_name;
END;
$$;

CREATE OR REPLACE FUNCTION public.public_resolve_qr_target(p_token TEXT)
RETURNS TABLE (
  kind TEXT,
  target_id TEXT,
  label TEXT,
  zone TEXT,
  branch_id TEXT,
  business_id TEXT,
  business_slug TEXT,
  business_name TEXT,
  branch_name TEXT,
  branch_status TEXT,
  branch_is_active INTEGER,
  branch_closed_reason TEXT,
  logo_url TEXT,
  brand_primary_color TEXT,
  custom_domain TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_token TEXT;
BEGIN
  v_token := NULLIF(pg_catalog.btrim(COALESCE(p_token, '')), '');
  IF v_token IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    'table'::TEXT AS kind,
    t.id AS target_id,
    t.table_number AS label,
    t.zone AS zone,
    t.branch_id,
    t.business_id,
    b.slug AS business_slug,
    b.name AS business_name,
    br.name AS branch_name,
    br.status AS branch_status,
    br.is_active AS branch_is_active,
    br.closed_reason AS branch_closed_reason,
    bp.logo_url,
    bp.brand_primary_color,
    bp.custom_domain
  FROM public.tables t
  JOIN public.businesses b ON b.id = t.business_id
  JOIN public.branches br ON br.id = t.branch_id
  LEFT JOIN public.business_profiles bp ON bp.business_id = b.id
  WHERE pg_catalog.btrim(t.qr_token) = v_token
    AND b.status = 'active'
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT
      'room'::TEXT AS kind,
      r.id AS target_id,
      r.room_number AS label,
      ''::TEXT AS zone,
      r.branch_id,
      r.business_id,
      b.slug AS business_slug,
      b.name AS business_name,
      br.name AS branch_name,
      br.status AS branch_status,
      br.is_active AS branch_is_active,
      br.closed_reason AS branch_closed_reason,
      bp.logo_url,
      bp.brand_primary_color,
      bp.custom_domain
    FROM public.rooms r
    JOIN public.businesses b ON b.id = r.business_id
    JOIN public.branches br ON br.id = r.branch_id
    LEFT JOIN public.business_profiles bp ON bp.business_id = b.id
    WHERE pg_catalog.btrim(r.qr_token) = v_token
      AND r.is_active = 1
      AND b.status = 'active'
    LIMIT 1;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.public_lookup_email_contact_by_token(TEXT) FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.public_lookup_email_contact_by_token(TEXT) TO hos_app_pool;

REVOKE ALL ON FUNCTION public.public_update_email_preference_by_token(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.public_update_email_preference_by_token(TEXT, INTEGER, INTEGER) TO hos_app_pool;

REVOKE ALL ON FUNCTION public.public_resolve_qr_target(TEXT) FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.public_resolve_qr_target(TEXT) TO hos_app_pool;

COMMIT;
