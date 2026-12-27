-- =============================================================================
-- HOSPITALITY OS — Migration 030: Production RLS Policy Parity & Context Hardening
--
-- Remediates critical production RLS defects discovered during the pre-cutover
-- live pg_policies audit against baseline 024 + migrations 025-029:
--   1. Drops legacy permissive `app_server_access_businesses` (015) on public.businesses
--      and enables FORCE ROW LEVEL SECURITY with strict tenant/platform/customer/rider scope.
--   2. Drops legacy `tenant_isolation_sessions` (015) on public.sessions and enforces strict
--      user / tenant / platform-admin session isolation with FORCE ROW LEVEL SECURITY.
--   3. Removes unsafe `current_setting('app.current_business_id', true) IS NULL` fallbacks
--      across customers, orders, deliveries, riders, notifications, subscription_notifications,
--      email_delivery_logs, subscriptions, licences, subscription_invoices, subscription_payments,
--      payment_webhook_events, catalog tables (branches, departments, products, rooms, room_categories),
--      and customer/rider child tables, enabling FORCE ROW LEVEL SECURITY on core tables.
--   4. Replaces broad `customer_read_*` catalog/rider policies with active-business &
--      assigned-relationship scoping, and tightens `users_rls_isolation` WITH CHECK / USING.
--   5. Updates `public.auth_lookup_login_user_by_email(TEXT)` to return `platform_account_status`
--      and `platform_employment_status` for fail-closed platform staff pre-authentication.
--
-- Rollback guidance (emergency pre-cutoff only):
--   To roll back only policies added in 030, restore from the verified pre-cutover encrypted
--   PostgreSQL dump rather than re-introducing `USING (true)` or `IS NULL` fallback policies.
-- =============================================================================

BEGIN;

-- Guard prerequisite roles from Migrations 008 & 029
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Missing required role hospitality_rls_enforced (apply Migration 008 first)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hos_app_pool') THEN
    RAISE EXCEPTION 'Missing required role hos_app_pool (apply Migration 029 first)';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. public.businesses — Remove legacy 015 `app_server_access_businesses` (`USING (true)`)
--    and enable FORCE ROW LEVEL SECURITY with scoped policies
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE public.businesses FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON TABLE public.businesses FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON TABLE public.businesses FROM authenticated; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN REVOKE ALL ON TABLE public.businesses FROM service_role; END IF;
END $$;
GRANT SELECT ON TABLE public.businesses TO hos_app_pool;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.businesses TO hospitality_rls_enforced;

ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.businesses FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_server_access_businesses ON public.businesses;
DROP POLICY IF EXISTS hos_app_pool_read_active_businesses ON public.businesses;
CREATE POLICY hos_app_pool_read_active_businesses
  ON public.businesses
  FOR SELECT TO hos_app_pool
  USING (status = 'active');

DROP POLICY IF EXISTS rls_enforced_businesses_access ON public.businesses;
CREATE POLICY rls_enforced_businesses_access
  ON public.businesses
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND (
        status = 'active'
        OR EXISTS (
          SELECT 1 FROM public.orders o
          WHERE o.business_id = businesses.id
            AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
        )
        OR EXISTS (
          SELECT 1 FROM public.reservations r
          WHERE r.business_id = businesses.id
            AND r.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
        )
      )
    )
    OR (
      NULLIF(current_setting('app.current_rider_id', true), '') IS NOT NULL
      AND (
        EXISTS (
          SELECT 1 FROM public.riders rd
          WHERE rd.id = NULLIF(current_setting('app.current_rider_id', true), '')
            AND rd.business_id = businesses.id
        )
        OR EXISTS (
          SELECT 1 FROM public.deliveries d
          WHERE d.business_id = businesses.id
            AND (
              d.rider_id = NULLIF(current_setting('app.current_rider_id', true), '')
              OR EXISTS (
                SELECT 1 FROM public.rider_assignments ra
                WHERE ra.delivery_id = d.id
                  AND ra.rider_id = NULLIF(current_setting('app.current_rider_id', true), '')
              )
            )
        )
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND id = NULLIF(current_setting('app.current_business_id', true), '')
    )
  );

-- ---------------------------------------------------------------------------
-- 2. public.sessions — Remove legacy 015 `tenant_isolation_sessions` (`IS NULL` fallback)
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE public.sessions FROM PUBLIC, hos_app_pool;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON TABLE public.sessions FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON TABLE public.sessions FROM authenticated; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN REVOKE ALL ON TABLE public.sessions FROM service_role; END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sessions TO hospitality_rls_enforced;

ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_sessions ON public.sessions;
DROP POLICY IF EXISTS app_server_access_sessions ON public.sessions;
DROP POLICY IF EXISTS sessions_rls_isolation ON public.sessions;
CREATE POLICY sessions_rls_isolation
  ON public.sessions
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id IS NOT NULL
      AND (
        business_id = NULLIF(current_setting('app.current_business_id', true), '')
        OR EXISTS (
          SELECT 1 FROM public.employees e
          WHERE e.user_id = sessions.user_id
            AND e.business_id = NULLIF(current_setting('app.current_business_id', true), '')
        )
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id IS NOT NULL
      AND (
        business_id = NULLIF(current_setting('app.current_business_id', true), '')
        OR EXISTS (
          SELECT 1 FROM public.employees e
          WHERE e.user_id = sessions.user_id
            AND e.business_id = NULLIF(current_setting('app.current_business_id', true), '')
        )
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 3. public.users — Tighten tenant WITH CHECK and prevent tenant mutation of customer users
-- ---------------------------------------------------------------------------
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_server_access_users ON public.users;
DROP POLICY IF EXISTS users_rls_isolation ON public.users;
CREATE POLICY users_rls_isolation
  ON public.users
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND id = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND (
        EXISTS (
          SELECT 1 FROM public.employees e
          WHERE e.user_id = users.id
            AND e.business_id = NULLIF(current_setting('app.current_business_id', true), '')
        )
        OR EXISTS (
          SELECT 1 FROM public.businesses b
          WHERE b.owner_user_id = users.id
            AND b.id = NULLIF(current_setting('app.current_business_id', true), '')
        )
        OR EXISTS (
          SELECT 1 FROM public.ownership_transfers ot
          WHERE (ot.from_user_id = users.id OR ot.to_user_id = users.id)
            AND ot.business_id = NULLIF(current_setting('app.current_business_id', true), '')
        )
        OR EXISTS (
          SELECT 1 FROM public.riders r
          WHERE r.user_id = users.id
            AND r.business_id = NULLIF(current_setting('app.current_business_id', true), '')
        )
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND id = NULLIF(current_setting('app.current_user_id', true), '')
      AND portal_type != 'platform_admin'
      AND NULLIF(BTRIM(COALESCE(platform_role, '')), '') IS NULL
    )
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND NULLIF(BTRIM(COALESCE(platform_role, '')), '') IS NULL
      AND (
        portal_type IN ('staff', 'rider')
        OR (
          portal_type = 'ceo'
          AND (
            EXISTS (
              SELECT 1 FROM public.employees e
              WHERE e.user_id = users.id
                AND e.business_id = NULLIF(current_setting('app.current_business_id', true), '')
            )
            OR EXISTS (
              SELECT 1 FROM public.ownership_transfers ot
              WHERE ot.to_user_id = users.id
                AND ot.business_id = NULLIF(current_setting('app.current_business_id', true), '')
            )
            OR EXISTS (
              SELECT 1 FROM public.businesses b
              WHERE b.owner_user_id = users.id
                AND b.id = NULLIF(current_setting('app.current_business_id', true), '')
            )
          )
        )
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 4. Remove unsafe IS NULL business-context fallbacks & enable FORCE RLS on
--    customers, orders, deliveries, riders, and related customer/rider tables
-- ---------------------------------------------------------------------------

-- 4a. customers
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_customers ON public.customers;
CREATE POLICY tenant_isolation_customers
  ON public.customers
  FOR ALL TO hospitality_rls_enforced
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
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
  );

-- 4b. orders
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_orders ON public.orders;
CREATE POLICY tenant_isolation_orders
  ON public.orders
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

-- 4c. deliveries
ALTER TABLE public.deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.deliveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_deliveries ON public.deliveries;
CREATE POLICY tenant_isolation_deliveries
  ON public.deliveries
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

-- 4d. riders — tighten tenant fallback and replace broad `customer_read_riders`
ALTER TABLE public.riders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.riders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_riders ON public.riders;
CREATE POLICY tenant_isolation_riders
  ON public.riders
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND (
        business_id = NULLIF(current_setting('app.current_business_id', true), '')
        OR (rider_type = 'external_pool' AND is_approved = 1)
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
  );

DROP POLICY IF EXISTS rider_self_select ON public.riders;
CREATE POLICY rider_self_select
  ON public.riders
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_rider_id', true), '') IS NOT NULL
    AND id = NULLIF(current_setting('app.current_rider_id', true), '')
  );

DROP POLICY IF EXISTS customer_read_riders ON public.riders;
DROP POLICY IF EXISTS customer_assigned_riders_select ON public.riders;
CREATE POLICY customer_assigned_riders_select
  ON public.riders
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.deliveries d
      JOIN public.orders o ON o.id = d.order_id
      WHERE d.rider_id = riders.id
        AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    )
  );

-- 4e. Customer/rider child tables that already have customer_self_* / rider_* policies in 029:
--     eliminate remaining legacy IS NULL fallbacks and enforce FORCE RLS.
DO $$
DECLARE
  tbl TEXT;
  strict_child_tables TEXT[] := ARRAY[
    'reservations',
    'customer_folios',
    'folio_charges',
    'payments',
    'department_orders',
    'order_eta_history',
    'guest_registrations',
    'virtual_payment_accounts',
    'customer_notification_logs',
    'rider_assignments',
    'rider_cash_ledger',
    'delivery_issues',
    'delivery_location_updates'
  ];
BEGIN
  FOREACH tbl IN ARRAY strict_child_tables LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = tbl) THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON public.%I', tbl, tbl);
      EXECUTE format(
        'CREATE POLICY tenant_isolation_%I ON public.%I
         FOR ALL TO hospitality_rls_enforced
         USING (
           current_setting(''app.is_platform_admin'', true) = ''true''
           OR (
             NULLIF(current_setting(''app.current_business_id'', true), '''') IS NOT NULL
             AND business_id = NULLIF(current_setting(''app.current_business_id'', true), '''')
           )
         )
         WITH CHECK (
           current_setting(''app.is_platform_admin'', true) = ''true''
           OR (
             NULLIF(current_setting(''app.current_business_id'', true), '''') IS NOT NULL
             AND business_id = NULLIF(current_setting(''app.current_business_id'', true), '''')
           )
         )',
        tbl, tbl
      );
    END IF;
  END LOOP;
END $$;

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_order_items ON public.order_items;
CREATE POLICY tenant_isolation_order_items
  ON public.order_items
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.id = order_items.order_id
          AND o.business_id = NULLIF(current_setting('app.current_business_id', true), '')
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.id = order_items.order_id
          AND o.business_id = NULLIF(current_setting('app.current_business_id', true), '')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 5. Notifications, subscription_notifications, email_delivery_logs,
--    and billing/licensing tables (remove IS NULL fallbacks + FORCE RLS)
-- ---------------------------------------------------------------------------

-- 5a. notifications
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_notifications ON public.notifications;
CREATE POLICY tenant_isolation_notifications
  ON public.notifications
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR (
      recipient_user_id IS NOT NULL
      AND recipient_user_id = NULLIF(current_setting('app.current_user_id', true), '')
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
      AND recipient_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = recipient_user_id
          AND u.portal_type = 'platform_admin'
          AND u.is_active = 1
      )
    )
  );

-- 5b. subscription_notifications
ALTER TABLE public.subscription_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_sub_notifications ON public.subscription_notifications;
CREATE POLICY tenant_isolation_sub_notifications
  ON public.subscription_notifications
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

-- 5c. email_delivery_logs
ALTER TABLE public.email_delivery_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_delivery_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_email_delivery_logs ON public.email_delivery_logs;
CREATE POLICY tenant_isolation_email_delivery_logs
  ON public.email_delivery_logs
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

-- 5d. subscriptions, licences, subscription_invoices, subscription_payments, payment_webhook_events
DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('subscriptions', 'tenant_isolation_subscriptions'),
      ('licences', 'tenant_isolation_licences'),
      ('subscription_invoices', 'tenant_isolation_sub_invoices'),
      ('subscription_payments', 'tenant_isolation_sub_payments'),
      ('payment_webhook_events', 'tenant_isolation_payment_webhook_events')
    ) AS t(tbl, pol)
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', rec.tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', rec.tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', rec.pol, rec.tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I
       FOR ALL TO hospitality_rls_enforced
       USING (
         current_setting(''app.is_platform_admin'', true) = ''true''
         OR (
           NULLIF(current_setting(''app.current_business_id'', true), '''') IS NOT NULL
           AND business_id = NULLIF(current_setting(''app.current_business_id'', true), '''')
         )
       )
       WITH CHECK (
         current_setting(''app.is_platform_admin'', true) = ''true''
         OR (
           NULLIF(current_setting(''app.current_business_id'', true), '''') IS NOT NULL
           AND business_id = NULLIF(current_setting(''app.current_business_id'', true), '''')
         )
       )',
      rec.pol, rec.tbl
    );
  END LOOP;
END $$;

-- Also harmonize duplicate legacy policy names observed in 001/002 on bank_transfer_submissions & business_payment_methods
ALTER TABLE public.bank_transfer_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_transfer_submissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_bank_transfers ON public.bank_transfer_submissions;
DROP POLICY IF EXISTS tenant_isolation_bank_transfer_submissions ON public.bank_transfer_submissions;
CREATE POLICY tenant_isolation_bank_transfer_submissions
  ON public.bank_transfer_submissions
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

ALTER TABLE public.business_payment_methods ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_payment_methods FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_payment_methods ON public.business_payment_methods;
DROP POLICY IF EXISTS tenant_isolation_business_payment_methods ON public.business_payment_methods;
CREATE POLICY tenant_isolation_business_payment_methods
  ON public.business_payment_methods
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

-- ---------------------------------------------------------------------------
-- 6. Catalog Tables (branches, departments, products, rooms, room_categories)
--    Remove legacy `IS NULL` policies, enable FORCE RLS, and scope customer reads
--    strictly to active businesses or the customer's/rider's own linked records
-- ---------------------------------------------------------------------------

-- 6a. branches
ALTER TABLE public.branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_branches ON public.branches;
CREATE POLICY tenant_isolation_branches
  ON public.branches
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

DROP POLICY IF EXISTS customer_read_active_branches ON public.branches;
CREATE POLICY customer_read_active_branches
  ON public.branches
  FOR SELECT TO hospitality_rls_enforced
  USING (
    (
      NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND (
        (
          status = 'active'
          AND is_active = 1
          AND EXISTS (
            SELECT 1 FROM public.businesses b
            WHERE b.id = branches.business_id AND b.status = 'active'
          )
        )
        OR EXISTS (
          SELECT 1 FROM public.orders o
          WHERE o.branch_id = branches.id
            AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
        )
        OR EXISTS (
          SELECT 1 FROM public.reservations r
          WHERE r.branch_id = branches.id
            AND r.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
        )
      )
    )
    OR (
      NULLIF(current_setting('app.current_rider_id', true), '') IS NOT NULL
      AND (
        EXISTS (
          SELECT 1 FROM public.riders rd
          WHERE rd.id = NULLIF(current_setting('app.current_rider_id', true), '')
            AND rd.branch_id = branches.id
        )
        OR EXISTS (
          SELECT 1 FROM public.deliveries d
          WHERE d.branch_id = branches.id
            AND (
              d.rider_id = NULLIF(current_setting('app.current_rider_id', true), '')
              OR EXISTS (
                SELECT 1 FROM public.rider_assignments ra
                WHERE ra.delivery_id = d.id
                  AND ra.rider_id = NULLIF(current_setting('app.current_rider_id', true), '')
              )
            )
        )
      )
    )
  );

-- 6b. departments
ALTER TABLE public.departments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.departments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_departments ON public.departments;
CREATE POLICY tenant_isolation_departments
  ON public.departments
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

DROP POLICY IF EXISTS customer_read_departments ON public.departments;
CREATE POLICY customer_read_departments
  ON public.departments
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND (
      (
        status = 'active'
        AND is_active = 1
        AND EXISTS (
          SELECT 1 FROM public.businesses b
          WHERE b.id = departments.business_id AND b.status = 'active'
        )
      )
      OR EXISTS (
        SELECT 1
        FROM public.department_orders dq
        JOIN public.orders o ON o.id = dq.order_id
        WHERE dq.department_id = departments.id
          AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
  );

-- 6c. products
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_products ON public.products;
CREATE POLICY tenant_isolation_products
  ON public.products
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

DROP POLICY IF EXISTS customer_read_products ON public.products;
CREATE POLICY customer_read_products
  ON public.products
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND (
      (
        is_active = 1
        AND EXISTS (
          SELECT 1 FROM public.businesses b
          WHERE b.id = products.business_id AND b.status = 'active'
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

-- 6d. rooms
ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rooms FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_rooms ON public.rooms;
CREATE POLICY tenant_isolation_rooms
  ON public.rooms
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

DROP POLICY IF EXISTS customer_read_rooms_and_categories ON public.rooms;
CREATE POLICY customer_read_rooms_and_categories
  ON public.rooms
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND (
      (
        is_active = 1
        AND EXISTS (
          SELECT 1 FROM public.businesses b
          WHERE b.id = rooms.business_id AND b.status = 'active'
        )
      )
      OR EXISTS (
        SELECT 1 FROM public.reservations r
        WHERE r.room_id = rooms.id
          AND r.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
  );

-- 6e. room_categories
ALTER TABLE public.room_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_room_categories ON public.room_categories;
CREATE POLICY tenant_isolation_room_categories
  ON public.room_categories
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

DROP POLICY IF EXISTS customer_read_room_categories ON public.room_categories;
CREATE POLICY customer_read_room_categories
  ON public.room_categories
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND (
      EXISTS (
        SELECT 1 FROM public.businesses b
        WHERE b.id = room_categories.business_id AND b.status = 'active'
      )
      OR EXISTS (
        SELECT 1
        FROM public.rooms rm
        JOIN public.reservations r ON r.room_id = rm.id
        WHERE rm.category_id = room_categories.id
          AND r.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 7. Update auth_lookup_login_user_by_email(TEXT) to include platform staff status
--    (enforces early fail-closed login check for suspended/terminated GNV staff)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.auth_lookup_login_user_by_email(TEXT);
CREATE OR REPLACE FUNCTION public.auth_lookup_login_user_by_email(p_email TEXT)
RETURNS TABLE (
  id TEXT,
  email TEXT,
  phone TEXT,
  password_hash TEXT,
  full_name TEXT,
  portal_type TEXT,
  platform_role TEXT,
  is_active INTEGER,
  email_verified INTEGER,
  email_verified_at TIMESTAMPTZ,
  must_change_password INTEGER,
  business_id TEXT,
  branch_id TEXT,
  department_id TEXT,
  department_type TEXT,
  department_name TEXT,
  employee_id TEXT,
  emp_role TEXT,
  emp_status TEXT,
  customer_id TEXT,
  rider_id TEXT,
  rider_type TEXT,
  rider_business_id TEXT,
  rider_branch_id TEXT,
  rider_status TEXT,
  business_status TEXT,
  disable_staff_login INTEGER,
  full_lockdown INTEGER,
  platform_account_status TEXT,
  platform_employment_status TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT
    u.id,
    u.email,
    u.phone,
    u.password_hash,
    u.full_name,
    u.portal_type,
    u.platform_role,
    u.is_active,
    u.email_verified,
    u.email_verified_at,
    COALESCE(u.must_change_password, 0) AS must_change_password,
    e.business_id,
    e.branch_id,
    e.department_id,
    d.type AS department_type,
    d.name AS department_name,
    e.id AS employee_id,
    e.role AS emp_role,
    e.status AS emp_status,
    c.id AS customer_id,
    rd.id AS rider_id,
    rd.rider_type,
    rd.business_id AS rider_business_id,
    rd.branch_id AS rider_branch_id,
    rd.account_status AS rider_status,
    b.status AS business_status,
    COALESCE(br.disable_staff_login, 0) AS disable_staff_login,
    COALESCE(br.full_lockdown, 0) AS full_lockdown,
    psp.account_status AS platform_account_status,
    psp.employment_status AS platform_employment_status
  FROM public.users u
  LEFT JOIN public.employees e ON e.user_id = u.id
  LEFT JOIN public.departments d ON d.id = e.department_id
  LEFT JOIN public.customers c ON c.user_id = u.id
  LEFT JOIN public.riders rd ON rd.user_id = u.id
  LEFT JOIN public.businesses b ON b.id = COALESCE(e.business_id, rd.business_id)
  LEFT JOIN public.business_restrictions br ON br.business_id = b.id
  LEFT JOIN public.platform_staff_profiles psp ON psp.user_id = u.id
  WHERE LOWER(u.email) = LOWER(BTRIM(p_email))
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.auth_lookup_login_user_by_email(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_lookup_login_user_by_email(TEXT)
  TO hos_app_pool;

COMMIT;
