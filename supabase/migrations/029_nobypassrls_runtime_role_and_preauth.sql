-- =============================================================================
-- Migration 029: Dedicated NOBYPASSRLS Runtime Role (`hos_app_pool`) &
--                Pre-Authentication Security Definer Boundary
-- =============================================================================
-- Architecture:
--   1. Provisions dedicated application runtime role `hos_app_pool` with:
--      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION.
--   2. Grants membership in `hospitality_rls_enforced` (with NOINHERIT, so
--      the pool stays constrained to `hos_app_pool` outside transactions and
--      switches ONLY inside explicit transactions via `SET LOCAL ROLE hospitality_rls_enforced`).
--   3. Locks down schema/table/sequence/function privileges for `hos_app_pool`.
--   4. Enables FORCE ROW LEVEL SECURITY on `users`, `sessions`, `email_otp_codes`
--      and adds customer-self / rider-self RLS policies under `hospitality_rls_enforced`.
--   5. Defines narrowly-scoped `SECURITY DEFINER` RPCs (`SET search_path = pg_catalog`)
--      for pre-authentication, OTP, session lookup/management, public QR/email
--      preference tokens, and system audit/email logs without giving `hos_app_pool`
--      broad table access or BYPASSRLS.
--
-- IMPORTANT SAFETY NOTES:
--   * Idempotent and additive (safe on fresh staging and existing production schemas).
--   * Contains NO hardcoded passwords or credentials. DBA / environment provisioning
--     sets login capability and password out of band:
--       ALTER ROLE hos_app_pool LOGIN PASSWORD '<strong-vault-managed-secret>';
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Provision Dedicated NOBYPASSRLS Runtime Role
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Migration 029 requires role hospitality_rls_enforced to exist first.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hos_app_pool') THEN
    CREATE ROLE hos_app_pool
      NOLOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS
      NOREPLICATION;
  ELSE
    ALTER ROLE hos_app_pool
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS
      NOREPLICATION;
  END IF;
END $$;

GRANT hospitality_rls_enforced TO hos_app_pool;

-- Prevent runtime roles from creating objects in public schema or owning tables
REVOKE ALL ON SCHEMA public FROM hos_app_pool;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, hos_app_pool, hospitality_rls_enforced;
GRANT USAGE ON SCHEMA public TO hos_app_pool, hospitality_rls_enforced;

-- Remove all ambient privileges on existing objects before applying strict allow-lists
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM hos_app_pool;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM hos_app_pool;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM hos_app_pool;

-- -----------------------------------------------------------------------------
-- 2. Minimum Direct Privileges & Public Catalog Policies for `hos_app_pool`
-- -----------------------------------------------------------------------------
-- Rate-limit buckets (anonymous & pre-auth throttling on outer pool)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_rate_limit_buckets TO hos_app_pool;

DROP POLICY IF EXISTS auth_rate_limit_hos_app_pool ON public.auth_rate_limit_buckets;
CREATE POLICY auth_rate_limit_hos_app_pool
  ON public.auth_rate_limit_buckets
  FOR ALL TO hos_app_pool
  USING (true)
  WITH CHECK (true);

-- Public unauthenticated catalog / storefront read-only tables (strictly active/published rows)
GRANT SELECT ON TABLE
  public.subscription_plans,
  public.promotional_offers,
  public.global_food_catalogue,
  public.external_delivery_providers,
  public.knowledge_base_articles,
  public.platform_announcements,
  public.businesses,
  public.business_profiles,
  public.branches,
  public.departments,
  public.room_categories,
  public.rooms,
  public.product_categories,
  public.products
TO hos_app_pool;

DROP POLICY IF EXISTS hos_app_pool_read_subscription_plans ON public.subscription_plans;
CREATE POLICY hos_app_pool_read_subscription_plans
  ON public.subscription_plans
  FOR SELECT TO hos_app_pool
  USING (is_active = 1 AND COALESCE(is_archived, 0) = 0);

DROP POLICY IF EXISTS hos_app_pool_read_promotional_offers ON public.promotional_offers;
CREATE POLICY hos_app_pool_read_promotional_offers
  ON public.promotional_offers
  FOR SELECT TO hos_app_pool
  USING (is_active = 1);

DROP POLICY IF EXISTS hos_app_pool_read_global_food_catalogue ON public.global_food_catalogue;
CREATE POLICY hos_app_pool_read_global_food_catalogue
  ON public.global_food_catalogue
  FOR SELECT TO hos_app_pool
  USING (true);

DROP POLICY IF EXISTS hos_app_pool_read_external_delivery_providers ON public.external_delivery_providers;
CREATE POLICY hos_app_pool_read_external_delivery_providers
  ON public.external_delivery_providers
  FOR SELECT TO hos_app_pool
  USING (is_active = 1);

DROP POLICY IF EXISTS hos_app_pool_read_knowledge_base_articles ON public.knowledge_base_articles;
CREATE POLICY hos_app_pool_read_knowledge_base_articles
  ON public.knowledge_base_articles
  FOR SELECT TO hos_app_pool
  USING (is_published = 1);

DROP POLICY IF EXISTS hos_app_pool_read_platform_announcements ON public.platform_announcements;
CREATE POLICY hos_app_pool_read_platform_announcements
  ON public.platform_announcements
  FOR SELECT TO hos_app_pool
  USING (is_active = 1);

ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY;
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
    OR id = NULLIF(current_setting('app.current_business_id', true), '')
    OR status = 'active'
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR id = NULLIF(current_setting('app.current_business_id', true), '')
  );

DROP POLICY IF EXISTS hos_app_pool_read_active_business_profiles ON public.business_profiles;
CREATE POLICY hos_app_pool_read_active_business_profiles
  ON public.business_profiles
  FOR SELECT TO hos_app_pool
  USING (
    EXISTS (
      SELECT 1 FROM public.businesses b
      WHERE b.id = business_profiles.business_id AND b.status = 'active'
    )
  );

DROP POLICY IF EXISTS hos_app_pool_read_active_branches ON public.branches;
CREATE POLICY hos_app_pool_read_active_branches
  ON public.branches
  FOR SELECT TO hos_app_pool
  USING (
    is_active = 1
    AND COALESCE(status, 'active') = 'active'
    AND EXISTS (
      SELECT 1 FROM public.businesses b
      WHERE b.id = branches.business_id AND b.status = 'active'
    )
  );

DROP POLICY IF EXISTS hos_app_pool_read_active_departments ON public.departments;
CREATE POLICY hos_app_pool_read_active_departments
  ON public.departments
  FOR SELECT TO hos_app_pool
  USING (
    is_active = 1
    AND COALESCE(status, 'active') = 'active'
    AND EXISTS (
      SELECT 1 FROM public.branches br
      JOIN public.businesses b ON b.id = br.business_id
      WHERE br.id = departments.branch_id
        AND br.is_active = 1
        AND COALESCE(br.status, 'active') = 'active'
        AND b.status = 'active'
    )
  );

DROP POLICY IF EXISTS hos_app_pool_read_active_room_categories ON public.room_categories;
CREATE POLICY hos_app_pool_read_active_room_categories
  ON public.room_categories
  FOR SELECT TO hos_app_pool
  USING (
    EXISTS (
      SELECT 1 FROM public.branches br
      JOIN public.businesses b ON b.id = br.business_id
      WHERE br.id = room_categories.branch_id
        AND br.is_active = 1
        AND COALESCE(br.status, 'active') = 'active'
        AND b.status = 'active'
    )
  );

DROP POLICY IF EXISTS hos_app_pool_read_active_rooms ON public.rooms;
CREATE POLICY hos_app_pool_read_active_rooms
  ON public.rooms
  FOR SELECT TO hos_app_pool
  USING (
    is_active = 1
    AND EXISTS (
      SELECT 1 FROM public.branches br
      JOIN public.businesses b ON b.id = br.business_id
      WHERE br.id = rooms.branch_id
        AND br.is_active = 1
        AND COALESCE(br.status, 'active') = 'active'
        AND b.status = 'active'
    )
  );

DROP POLICY IF EXISTS hos_app_pool_read_active_product_categories ON public.product_categories;
CREATE POLICY hos_app_pool_read_active_product_categories
  ON public.product_categories
  FOR SELECT TO hos_app_pool
  USING (
    EXISTS (
      SELECT 1 FROM public.departments d
      JOIN public.branches br ON br.id = d.branch_id
      JOIN public.businesses b ON b.id = br.business_id
      WHERE d.id = product_categories.department_id
        AND d.is_active = 1
        AND br.is_active = 1
        AND COALESCE(br.status, 'active') = 'active'
        AND b.status = 'active'
    )
  );

DROP POLICY IF EXISTS hos_app_pool_read_active_products ON public.products;
CREATE POLICY hos_app_pool_read_active_products
  ON public.products
  FOR SELECT TO hos_app_pool
  USING (
    is_active = 1
    AND is_available = 1
    AND product_type <> 'ingredient'
    AND EXISTS (
      SELECT 1 FROM public.branches br
      JOIN public.businesses b ON b.id = br.business_id
      WHERE br.id = products.branch_id
        AND br.is_active = 1
        AND COALESCE(br.status, 'active') = 'active'
        AND b.status = 'active'
    )
  );

-- -----------------------------------------------------------------------------
-- 3. Strict FORCE RLS on `users`, `sessions`, `email_otp_codes` &
--    Customer / Rider Self-Scoped RLS Policies under `hospitality_rls_enforced`
-- -----------------------------------------------------------------------------
REVOKE ALL ON TABLE public.users, public.sessions, public.email_otp_codes
  FROM PUBLIC, anon, authenticated, service_role, hos_app_pool;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.users, public.sessions, public.email_otp_codes
  TO hospitality_rls_enforced;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_server_access_users ON public.users;
DROP POLICY IF EXISTS users_rls_isolation ON public.users;
CREATE POLICY users_rls_isolation
  ON public.users
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR id = NULLIF(current_setting('app.current_user_id', true), '')
    OR EXISTS (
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
      SELECT 1 FROM public.customers c
      WHERE c.user_id = users.id
        AND c.business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR EXISTS (
      SELECT 1 FROM public.riders r
      WHERE r.user_id = users.id
        AND r.business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR id = NULLIF(current_setting('app.current_user_id', true), '')
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND portal_type IN ('staff', 'ceo', 'customer')
    )
  );

ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_server_access_sessions ON public.sessions;
DROP POLICY IF EXISTS sessions_rls_isolation ON public.sessions;
CREATE POLICY sessions_rls_isolation
  ON public.sessions
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR user_id = NULLIF(current_setting('app.current_user_id', true), '')
    OR (
      business_id IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.employees e
        WHERE e.user_id = sessions.user_id
          AND e.business_id = NULLIF(current_setting('app.current_business_id', true), '')
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR user_id = NULLIF(current_setting('app.current_user_id', true), '')
    OR (
      business_id IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.employees e
        WHERE e.user_id = sessions.user_id
          AND e.business_id = NULLIF(current_setting('app.current_business_id', true), '')
      )
    )
  );

ALTER TABLE public.email_otp_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_otp_codes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_server_access_email_otp_codes ON public.email_otp_codes;
DROP POLICY IF EXISTS email_otp_codes_rls_isolation ON public.email_otp_codes;
CREATE POLICY email_otp_codes_rls_isolation
  ON public.email_otp_codes
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR user_id = NULLIF(current_setting('app.current_user_id', true), '')
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR user_id = NULLIF(current_setting('app.current_user_id', true), '')
  );

-- Customer-self read/write isolation for multi-property customer portals
DROP POLICY IF EXISTS customer_self_customers ON public.customers;
CREATE POLICY customer_self_customers
  ON public.customers
  FOR ALL TO hospitality_rls_enforced
  USING (
    id = NULLIF(current_setting('app.current_customer_id', true), '')
    OR user_id = NULLIF(current_setting('app.current_user_id', true), '')
  )
  WITH CHECK (
    user_id = NULLIF(current_setting('app.current_user_id', true), '')
  );

DROP POLICY IF EXISTS customer_self_orders_select ON public.orders;
CREATE POLICY customer_self_orders_select
  ON public.orders
  FOR SELECT TO hospitality_rls_enforced
  USING (
    customer_id IS NOT NULL
    AND customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
  );

DROP POLICY IF EXISTS customer_self_reservations_select ON public.reservations;
CREATE POLICY customer_self_reservations_select
  ON public.reservations
  FOR SELECT TO hospitality_rls_enforced
  USING (
    customer_id IS NOT NULL
    AND customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
  );

DROP POLICY IF EXISTS customer_self_folios_select ON public.customer_folios;
CREATE POLICY customer_self_folios_select
  ON public.customer_folios
  FOR SELECT TO hospitality_rls_enforced
  USING (
    customer_id IS NOT NULL
    AND customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
  );

DROP POLICY IF EXISTS customer_self_folio_charges_select ON public.folio_charges;
CREATE POLICY customer_self_folio_charges_select
  ON public.folio_charges
  FOR SELECT TO hospitality_rls_enforced
  USING (
    EXISTS (
      SELECT 1 FROM public.customer_folios cf
      WHERE cf.id = folio_charges.folio_id
        AND cf.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    )
  );

DROP POLICY IF EXISTS customer_self_payments_select ON public.payments;
CREATE POLICY customer_self_payments_select
  ON public.payments
  FOR SELECT TO hospitality_rls_enforced
  USING (
    (order_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = payments.order_id
        AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    ))
    OR (reservation_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.reservations r
      WHERE r.id = payments.reservation_id
        AND r.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    ))
    OR (folio_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.customer_folios cf
      WHERE cf.id = payments.folio_id
        AND cf.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    ))
  );

DROP POLICY IF EXISTS customer_self_department_orders_select ON public.department_orders;
CREATE POLICY customer_self_department_orders_select
  ON public.department_orders
  FOR SELECT TO hospitality_rls_enforced
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = department_orders.order_id
        AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    )
  );

DROP POLICY IF EXISTS customer_self_order_items_select ON public.order_items;
CREATE POLICY customer_self_order_items_select
  ON public.order_items
  FOR SELECT TO hospitality_rls_enforced
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = order_items.order_id
        AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    )
  );

DROP POLICY IF EXISTS customer_self_order_eta_history_select ON public.order_eta_history;
CREATE POLICY customer_self_order_eta_history_select
  ON public.order_eta_history
  FOR SELECT TO hospitality_rls_enforced
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = order_eta_history.order_id
        AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    )
  );

DROP POLICY IF EXISTS customer_self_deliveries_select ON public.deliveries;
CREATE POLICY customer_self_deliveries_select
  ON public.deliveries
  FOR SELECT TO hospitality_rls_enforced
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = deliveries.order_id
        AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    )
  );

DROP POLICY IF EXISTS customer_self_guest_registrations_select ON public.guest_registrations;
CREATE POLICY customer_self_guest_registrations_select
  ON public.guest_registrations
  FOR SELECT TO hospitality_rls_enforced
  USING (
    customer_id IS NOT NULL
    AND customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
  );

DROP POLICY IF EXISTS customer_self_virtual_payment_accounts_select ON public.virtual_payment_accounts;
CREATE POLICY customer_self_virtual_payment_accounts_select
  ON public.virtual_payment_accounts
  FOR SELECT TO hospitality_rls_enforced
  USING (
    (order_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = virtual_payment_accounts.order_id
        AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    ))
    OR (reservation_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.reservations r
      WHERE r.id = virtual_payment_accounts.reservation_id
        AND r.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    ))
    OR (folio_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.customer_folios cf
      WHERE cf.id = virtual_payment_accounts.folio_id
        AND cf.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    ))
  );

DROP POLICY IF EXISTS customer_self_notification_logs_select ON public.customer_notification_logs;
CREATE POLICY customer_self_notification_logs_select
  ON public.customer_notification_logs
  FOR SELECT TO hospitality_rls_enforced
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = customer_notification_logs.order_id
        AND o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
    )
  );

DROP POLICY IF EXISTS customer_self_notifications ON public.notifications;
CREATE POLICY customer_self_notifications
  ON public.notifications
  FOR ALL TO hospitality_rls_enforced
  USING (
    recipient_user_id IS NOT NULL
    AND recipient_user_id = NULLIF(current_setting('app.current_user_id', true), '')
  )
  WITH CHECK (
    recipient_user_id IS NOT NULL
    AND recipient_user_id = NULLIF(current_setting('app.current_user_id', true), '')
  );

-- Allow customer context to resolve branch/department metadata linked to their orders
DROP POLICY IF EXISTS customer_read_active_branches ON public.branches;
CREATE POLICY customer_read_active_branches
  ON public.branches
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    OR NULLIF(current_setting('app.current_rider_id', true), '') IS NOT NULL
  );

DROP POLICY IF EXISTS customer_read_departments ON public.departments;
CREATE POLICY customer_read_departments
  ON public.departments
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
  );

DROP POLICY IF EXISTS customer_read_products ON public.products;
CREATE POLICY customer_read_products
  ON public.products
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
  );

DROP POLICY IF EXISTS customer_read_rooms_and_categories ON public.rooms;
CREATE POLICY customer_read_rooms_and_categories
  ON public.rooms
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
  );

DROP POLICY IF EXISTS customer_read_room_categories ON public.room_categories;
CREATE POLICY customer_read_room_categories
  ON public.room_categories
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
  );

DROP POLICY IF EXISTS customer_read_riders ON public.riders;
CREATE POLICY customer_read_riders
  ON public.riders
  FOR SELECT TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    OR id = NULLIF(current_setting('app.current_rider_id', true), '')
  );

DROP POLICY IF EXISTS rider_self_update ON public.riders;
CREATE POLICY rider_self_update
  ON public.riders
  FOR UPDATE TO hospitality_rls_enforced
  USING (id = NULLIF(current_setting('app.current_rider_id', true), ''))
  WITH CHECK (id = NULLIF(current_setting('app.current_rider_id', true), ''));

DROP POLICY IF EXISTS rider_assigned_deliveries ON public.deliveries;
CREATE POLICY rider_assigned_deliveries
  ON public.deliveries
  FOR ALL TO hospitality_rls_enforced
  USING (
    rider_id = NULLIF(current_setting('app.current_rider_id', true), '')
    OR EXISTS (
      SELECT 1 FROM public.rider_assignments ra
      WHERE ra.delivery_id = deliveries.id
        AND ra.rider_id = NULLIF(current_setting('app.current_rider_id', true), '')
    )
  )
  WITH CHECK (
    rider_id = NULLIF(current_setting('app.current_rider_id', true), '')
  );

CREATE OR REPLACE FUNCTION public.rls_rider_owns_order_delivery(p_order_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT COALESCE(NULLIF(pg_catalog.current_setting('app.current_rider_id', true), '') IS NOT NULL, FALSE)
    AND EXISTS (
      SELECT 1
      FROM public.deliveries d
      WHERE d.order_id = p_order_id
        AND d.rider_id = NULLIF(pg_catalog.current_setting('app.current_rider_id', true), '')
    );
$$;

REVOKE ALL ON FUNCTION public.rls_rider_owns_order_delivery(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hos_app_pool;
GRANT EXECUTE ON FUNCTION public.rls_rider_owns_order_delivery(TEXT)
  TO hospitality_rls_enforced;

DROP POLICY IF EXISTS rider_assigned_orders_select ON public.orders;
CREATE POLICY rider_assigned_orders_select
  ON public.orders
  FOR SELECT TO hospitality_rls_enforced
  USING (public.rls_rider_owns_order_delivery(id));

DROP POLICY IF EXISTS rider_assigned_assignments ON public.rider_assignments;
CREATE POLICY rider_assigned_assignments
  ON public.rider_assignments
  FOR ALL TO hospitality_rls_enforced
  USING (rider_id = NULLIF(current_setting('app.current_rider_id', true), ''))
  WITH CHECK (rider_id = NULLIF(current_setting('app.current_rider_id', true), ''));

DROP POLICY IF EXISTS rider_cash_ledger_self ON public.rider_cash_ledger;
CREATE POLICY rider_cash_ledger_self
  ON public.rider_cash_ledger
  FOR SELECT TO hospitality_rls_enforced
  USING (rider_id = NULLIF(current_setting('app.current_rider_id', true), ''));

DROP POLICY IF EXISTS rider_assigned_customers_select ON public.customers;
CREATE POLICY rider_assigned_customers_select
  ON public.customers
  FOR SELECT TO hospitality_rls_enforced
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.customer_id = customers.id
        AND public.rls_rider_owns_order_delivery(o.id)
    )
  );

-- Align support ticket RLS so NULL-business customer/rider tickets remain strictly user-scoped
ALTER TABLE public.support_tickets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_support_tickets ON public.support_tickets;
CREATE POLICY tenant_isolation_support_tickets ON public.support_tickets
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      business_id IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR (
      business_id IS NULL
      AND NULLIF(current_setting('app.current_business_id', true), '') IS NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      business_id IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR (
      business_id IS NULL
      AND NULLIF(current_setting('app.current_business_id', true), '') IS NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
  );

ALTER TABLE public.support_ticket_messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_support_ticket_messages ON public.support_ticket_messages;
CREATE POLICY tenant_isolation_support_ticket_messages ON public.support_ticket_messages
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR EXISTS (
      SELECT 1 FROM public.support_tickets st
      WHERE st.id = ticket_id
        AND (
          (st.business_id IS NOT NULL AND st.business_id = NULLIF(current_setting('app.current_business_id', true), ''))
          OR (st.business_id IS NULL AND NULLIF(current_setting('app.current_business_id', true), '') IS NULL AND st.user_id = NULLIF(current_setting('app.current_user_id', true), ''))
        )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR EXISTS (
      SELECT 1 FROM public.support_tickets st
      WHERE st.id = ticket_id
        AND (
          (st.business_id IS NOT NULL AND st.business_id = NULLIF(current_setting('app.current_business_id', true), ''))
          OR (st.business_id IS NULL AND NULLIF(current_setting('app.current_business_id', true), '') IS NULL AND st.user_id = NULLIF(current_setting('app.current_user_id', true), ''))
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
            (st.business_id IS NOT NULL AND st.business_id = NULLIF(current_setting('app.current_business_id', true), ''))
            OR (st.business_id IS NULL AND NULLIF(current_setting('app.current_business_id', true), '') IS NULL AND st.user_id = NULLIF(current_setting('app.current_user_id', true), ''))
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
            (st.business_id IS NOT NULL AND st.business_id = NULLIF(current_setting('app.current_business_id', true), ''))
            OR (st.business_id IS NULL AND NULLIF(current_setting('app.current_business_id', true), '') IS NULL AND st.user_id = NULLIF(current_setting('app.current_user_id', true), ''))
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
            (st.business_id IS NOT NULL AND st.business_id = NULLIF(current_setting('app.current_business_id', true), ''))
            OR (st.business_id IS NULL AND NULLIF(current_setting('app.current_business_id', true), '') IS NULL AND st.user_id = NULLIF(current_setting('app.current_user_id', true), ''))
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
            (st.business_id IS NOT NULL AND st.business_id = NULLIF(current_setting('app.current_business_id', true), ''))
            OR (st.business_id IS NULL AND NULLIF(current_setting('app.current_business_id', true), '') IS NULL AND st.user_id = NULLIF(current_setting('app.current_user_id', true), ''))
          )
      )
    )
  );

-- Align business_email_contacts RLS so platform admin sweeps & tenant transactions both comply strictly
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.business_email_contacts TO hospitality_rls_enforced;
ALTER TABLE public.business_email_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_email_contacts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_business_email_contacts ON public.business_email_contacts;
CREATE POLICY tenant_isolation_business_email_contacts ON public.business_email_contacts
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  );

-- -----------------------------------------------------------------------------
-- 4. Narrow, Hardened SECURITY DEFINER Pre-Authentication & Token Helpers
-- -----------------------------------------------------------------------------

-- 4.1 Check if an email address already belongs to any account (boolean only; zero PII/columns)
CREATE OR REPLACE FUNCTION public.auth_check_email_exists(p_email TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.users u
    WHERE LOWER(u.email) = LOWER(BTRIM(p_email))
  );
$$;

REVOKE ALL ON FUNCTION public.auth_check_email_exists(TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.auth_check_email_exists(TEXT)
  TO hos_app_pool, hospitality_rls_enforced;

-- 4.2 Lookup account credentials and active role metadata strictly for exact email at login/recovery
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
  full_lockdown INTEGER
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
    COALESCE(br.full_lockdown, 0) AS full_lockdown
  FROM public.users u
  LEFT JOIN public.employees e ON e.user_id = u.id
  LEFT JOIN public.departments d ON d.id = e.department_id
  LEFT JOIN public.customers c ON c.user_id = u.id
  LEFT JOIN public.riders rd ON rd.user_id = u.id
  LEFT JOIN public.businesses b ON b.id = COALESCE(e.business_id, rd.business_id)
  LEFT JOIN public.business_restrictions br ON br.business_id = b.id
  WHERE LOWER(u.email) = LOWER(BTRIM(p_email))
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.auth_lookup_login_user_by_email(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_lookup_login_user_by_email(TEXT)
  TO hos_app_pool;

-- 4.3 Lookup minimal account metadata strictly by email for OTP verification / password reset
CREATE OR REPLACE FUNCTION public.auth_lookup_user_for_otp(p_email TEXT)
RETURNS TABLE (
  id TEXT,
  email TEXT,
  full_name TEXT,
  portal_type TEXT,
  is_active INTEGER,
  email_verified INTEGER
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT u.id, u.email, u.full_name, u.portal_type, u.is_active, u.email_verified
  FROM public.users u
  WHERE LOWER(u.email) = LOWER(BTRIM(p_email))
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.auth_lookup_user_for_otp(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_lookup_user_for_otp(TEXT)
  TO hos_app_pool;

-- 4.4 Atomically issue an email OTP record with server-side cooldown enforcement
CREATE OR REPLACE FUNCTION public.auth_issue_email_otp(
  p_otp_id TEXT,
  p_user_id TEXT,
  p_email TEXT,
  p_purpose TEXT,
  p_code_hash TEXT,
  p_max_attempts INTEGER,
  p_expires_at TIMESTAMPTZ,
  p_cooldown_seconds INTEGER,
  p_bypass_cooldown BOOLEAN DEFAULT FALSE
)
RETURNS TABLE (
  issued BOOLEAN,
  retry_after_seconds INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_last_sent TIMESTAMPTZ;
  v_elapsed_sec INTEGER;
  v_now TIMESTAMPTZ := NOW();
BEGIN
  IF p_purpose NOT IN ('verify_email', 'reset_password', 'login_mfa', 'sensitive_action_mfa', 'mfa_recovery') THEN
    RAISE EXCEPTION 'Invalid OTP purpose';
  END IF;

  IF NOT COALESCE(p_bypass_cooldown, FALSE) THEN
    SELECT e.last_sent_at INTO v_last_sent
    FROM public.email_otp_codes e
    WHERE e.user_id = p_user_id
      AND e.purpose = p_purpose
      AND e.consumed_at IS NULL
    ORDER BY e.created_at DESC
    LIMIT 1;

    IF v_last_sent IS NOT NULL THEN
      v_elapsed_sec := FLOOR(EXTRACT(EPOCH FROM (v_now - v_last_sent)));
      IF v_elapsed_sec < GREATEST(1, COALESCE(p_cooldown_seconds, 60)) THEN
        issued := FALSE;
        retry_after_seconds := GREATEST(1, COALESCE(p_cooldown_seconds, 60) - GREATEST(0, v_elapsed_sec));
        RETURN NEXT;
        RETURN;
      END IF;
    END IF;
  END IF;

  UPDATE public.email_otp_codes
  SET consumed_at = v_now
  WHERE user_id = p_user_id
    AND purpose = p_purpose
    AND consumed_at IS NULL;

  INSERT INTO public.email_otp_codes (
    id, user_id, email, purpose, code_hash, attempts, max_attempts, expires_at, last_sent_at, created_at
  ) VALUES (
    p_otp_id,
    p_user_id,
    LOWER(BTRIM(p_email)),
    p_purpose,
    p_code_hash,
    0,
    GREATEST(1, LEAST(10, COALESCE(p_max_attempts, 5))),
    p_expires_at,
    v_now,
    v_now
  );

  issued := TRUE;
  retry_after_seconds := 0;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_issue_email_otp(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TIMESTAMPTZ, INTEGER, BOOLEAN)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_issue_email_otp(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TIMESTAMPTZ, INTEGER, BOOLEAN)
  TO hos_app_pool;

-- 4.5 Fetch active unconsumed OTP challenge for exact email and purpose
CREATE OR REPLACE FUNCTION public.auth_get_active_email_otp(p_email TEXT, p_purpose TEXT)
RETURNS TABLE (
  id TEXT,
  user_id TEXT,
  email TEXT,
  code_hash TEXT,
  attempts INTEGER,
  max_attempts INTEGER,
  expires_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT e.id, e.user_id, e.email, e.code_hash, e.attempts, e.max_attempts, e.expires_at
  FROM public.email_otp_codes e
  WHERE LOWER(e.email) = LOWER(BTRIM(p_email))
    AND e.purpose = p_purpose
    AND e.consumed_at IS NULL
  ORDER BY e.created_at DESC
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.auth_get_active_email_otp(TEXT, TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_get_active_email_otp(TEXT, TEXT)
  TO hos_app_pool;

-- 4.6 Atomically consume, expire, or increment attempt counters on an OTP row
CREATE OR REPLACE FUNCTION public.auth_consume_or_increment_otp(p_otp_id TEXT, p_action TEXT)
RETURNS TABLE (
  updated BOOLEAN,
  consumed BOOLEAN,
  new_attempts INTEGER,
  max_attempts INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_row public.email_otp_codes%ROWTYPE;
  v_now TIMESTAMPTZ := NOW();
BEGIN
  SELECT * INTO v_row
  FROM public.email_otp_codes
  WHERE id = p_otp_id
  FOR UPDATE;

  IF NOT FOUND THEN
    updated := FALSE;
    consumed := FALSE;
    new_attempts := 0;
    max_attempts := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  IF p_action = 'consume' THEN
    IF v_row.consumed_at IS NOT NULL THEN
      updated := FALSE;
      consumed := TRUE;
    ELSE
      UPDATE public.email_otp_codes
      SET consumed_at = v_now
      WHERE id = p_otp_id AND consumed_at IS NULL;
      updated := FOUND;
      consumed := TRUE;
    END IF;
    new_attempts := v_row.attempts;
    max_attempts := v_row.max_attempts;
    RETURN NEXT;
    RETURN;
  ELSIF p_action = 'expire' THEN
    UPDATE public.email_otp_codes
    SET consumed_at = COALESCE(consumed_at, v_now)
    WHERE id = p_otp_id;
    updated := TRUE;
    consumed := TRUE;
    new_attempts := v_row.attempts;
    max_attempts := v_row.max_attempts;
    RETURN NEXT;
    RETURN;
  ELSIF p_action = 'increment_attempt' THEN
    IF v_row.consumed_at IS NOT NULL THEN
      updated := FALSE;
      consumed := TRUE;
      new_attempts := v_row.attempts;
      max_attempts := v_row.max_attempts;
      RETURN NEXT;
      RETURN;
    END IF;

    new_attempts := v_row.attempts + 1;
    consumed := new_attempts >= v_row.max_attempts;
    UPDATE public.email_otp_codes e
    SET attempts = new_attempts,
        consumed_at = CASE WHEN new_attempts >= v_row.max_attempts THEN v_now ELSE e.consumed_at END
    WHERE e.id = p_otp_id;
    updated := TRUE;
    max_attempts := v_row.max_attempts;
    RETURN NEXT;
    RETURN;
  END IF;

  RAISE EXCEPTION 'Invalid OTP state transition action: %', p_action;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_consume_or_increment_otp(TEXT, TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_consume_or_increment_otp(TEXT, TEXT)
  TO hos_app_pool;

-- 4.7 Resolve authenticated session strictly by hashed bearer/cookie token
DROP FUNCTION IF EXISTS public.auth_resolve_session_by_token_hash(TEXT);
CREATE OR REPLACE FUNCTION public.auth_resolve_session_by_token_hash(p_token_hash TEXT)
RETURNS TABLE (
  session_id TEXT,
  user_id TEXT,
  session_business_id TEXT,
  session_branch_id TEXT,
  expires_at TIMESTAMPTZ,
  absolute_expires_at TIMESTAMPTZ,
  mfa_verified_at TIMESTAMPTZ,
  portal_scope TEXT,
  revoked_at TIMESTAMPTZ,
  email TEXT,
  full_name TEXT,
  portal_type TEXT,
  platform_role TEXT,
  email_verified INTEGER,
  user_active INTEGER,
  must_change_password INTEGER,
  employee_id TEXT,
  emp_business_id TEXT,
  emp_branch_id TEXT,
  delegated_branches_json TEXT,
  department_id TEXT,
  role TEXT,
  permissions_json TEXT,
  permission_overrides_json TEXT,
  emp_status TEXT,
  department_type TEXT,
  department_name TEXT,
  customer_id TEXT,
  rider_id TEXT,
  rider_type TEXT,
  rider_business_id TEXT,
  rider_branch_id TEXT,
  rider_status TEXT,
  business_status TEXT,
  disable_staff_login INTEGER,
  full_lockdown INTEGER
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT
    s.id AS session_id,
    s.user_id,
    s.business_id AS session_business_id,
    s.branch_id AS session_branch_id,
    s.expires_at,
    s.absolute_expires_at,
    s.mfa_verified_at,
    s.portal_scope,
    s.revoked_at,
    u.email,
    u.full_name,
    u.portal_type,
    u.platform_role,
    u.email_verified,
    u.is_active AS user_active,
    COALESCE(u.must_change_password, 0) AS must_change_password,
    e.id AS employee_id,
    e.business_id AS emp_business_id,
    e.branch_id AS emp_branch_id,
    e.delegated_branches_json,
    e.department_id,
    e.role,
    e.permissions_json,
    e.permission_overrides_json,
    e.status AS emp_status,
    d.type AS department_type,
    d.name AS department_name,
    c.id AS customer_id,
    rd.id AS rider_id,
    rd.rider_type,
    rd.business_id AS rider_business_id,
    rd.branch_id AS rider_branch_id,
    rd.account_status AS rider_status,
    b.status AS business_status,
    COALESCE(br.disable_staff_login, 0) AS disable_staff_login,
    COALESCE(br.full_lockdown, 0) AS full_lockdown
  FROM public.sessions s
  JOIN public.users u ON u.id = s.user_id
  LEFT JOIN public.employees e ON e.user_id = u.id
  LEFT JOIN public.departments d ON d.id = e.department_id
  LEFT JOIN public.customers c ON c.user_id = u.id
  LEFT JOIN public.riders rd ON rd.user_id = u.id
  LEFT JOIN public.businesses b ON b.id = COALESCE(e.business_id, rd.business_id, s.business_id)
  LEFT JOIN public.business_restrictions br ON br.business_id = b.id
  WHERE s.token_hash = p_token_hash
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.auth_resolve_session_by_token_hash(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_resolve_session_by_token_hash(TEXT)
  TO hos_app_pool;

-- 4.8 Read user portal_type for TTL selection prior to session insertion
CREATE OR REPLACE FUNCTION public.auth_get_user_session_ttl_meta(p_user_id TEXT)
RETURNS TABLE (
  portal_type TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT u.portal_type
  FROM public.users u
  WHERE u.id = p_user_id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.auth_get_user_session_ttl_meta(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_get_user_session_ttl_meta(TEXT)
  TO hos_app_pool;

-- 4.9 Insert new authenticated session row
CREATE OR REPLACE FUNCTION public.auth_create_user_session(
  p_session_id TEXT,
  p_token_hash TEXT,
  p_user_id TEXT,
  p_business_id TEXT,
  p_branch_id TEXT,
  p_device_info TEXT,
  p_ip_address TEXT,
  p_expires_at TIMESTAMPTZ,
  p_last_active_at TIMESTAMPTZ,
  p_absolute_expires_at TIMESTAMPTZ,
  p_mfa_verified_at TIMESTAMPTZ,
  p_portal_scope TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  INSERT INTO public.sessions (
    id, token_hash, user_id, business_id, branch_id, device_info, ip_address,
    expires_at, last_active_at, absolute_expires_at, mfa_verified_at, portal_scope
  ) VALUES (
    p_session_id,
    p_token_hash,
    p_user_id,
    NULLIF(p_business_id, ''),
    NULLIF(p_branch_id, ''),
    COALESCE(p_device_info, ''),
    COALESCE(p_ip_address, ''),
    p_expires_at,
    p_last_active_at,
    p_absolute_expires_at,
    p_mfa_verified_at,
    COALESCE(NULLIF(p_portal_scope, ''), 'standard')
  );
  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_create_user_session(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_create_user_session(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TEXT)
  TO hos_app_pool;

-- 4.10 Touch activity or revoke single / user sessions
CREATE OR REPLACE FUNCTION public.auth_touch_or_revoke_session(
  p_mode TEXT,
  p_session_id TEXT DEFAULT NULL,
  p_user_id TEXT DEFAULT NULL,
  p_expires_at TIMESTAMPTZ DEFAULT NULL,
  p_last_active_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_count INTEGER := 0;
BEGIN
  IF p_mode = 'refresh' THEN
    UPDATE public.sessions
    SET expires_at = p_expires_at,
        last_active_at = p_last_active_at
    WHERE id = p_session_id
      AND revoked_at IS NULL;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
  ELSIF p_mode = 'revoke_by_id' THEN
    UPDATE public.sessions
    SET revoked_at = NOW()
    WHERE id = p_session_id
      AND revoked_at IS NULL;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
  ELSIF p_mode = 'revoke_all_for_user' THEN
    UPDATE public.sessions
    SET revoked_at = NOW()
    WHERE user_id = p_user_id
      AND revoked_at IS NULL;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
  END IF;

  RAISE EXCEPTION 'Invalid session lifecycle operation mode: %', p_mode;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_touch_or_revoke_session(TEXT, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_touch_or_revoke_session(TEXT, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ)
  TO hos_app_pool;

-- 4.11 Fetch user password state by exact user ID (strictly for verified session change-password)
CREATE OR REPLACE FUNCTION public.auth_get_user_password_state(p_user_id TEXT)
RETURNS TABLE (
  id TEXT,
  email TEXT,
  full_name TEXT,
  portal_type TEXT,
  is_active INTEGER,
  email_verified INTEGER,
  must_change_password INTEGER,
  password_hash TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT
    u.id,
    u.email,
    u.full_name,
    u.portal_type,
    u.is_active,
    u.email_verified,
    COALESCE(u.must_change_password, 0) AS must_change_password,
    u.password_hash
  FROM public.users u
  WHERE u.id = p_user_id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.auth_get_user_password_state(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_get_user_password_state(TEXT)
  TO hos_app_pool;

-- 4.12 Update password hash, clear must_change_password, and optionally revoke sessions atomically
CREATE OR REPLACE FUNCTION public.auth_update_user_password(
  p_user_id TEXT,
  p_new_password_hash TEXT,
  p_clear_must_change BOOLEAN DEFAULT TRUE,
  p_revoke_sessions BOOLEAN DEFAULT TRUE
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
BEGIN
  UPDATE public.users
  SET password_hash = p_new_password_hash,
      must_change_password = CASE WHEN p_clear_must_change THEN 0 ELSE must_change_password END,
      password_changed_at = v_now,
      updated_at = v_now
  WHERE id = p_user_id;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  IF p_revoke_sessions THEN
    UPDATE public.sessions
    SET revoked_at = v_now
    WHERE user_id = p_user_id
      AND revoked_at IS NULL;
  END IF;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_update_user_password(TEXT, TEXT, BOOLEAN, BOOLEAN)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_update_user_password(TEXT, TEXT, BOOLEAN, BOOLEAN)
  TO hos_app_pool;

-- 4.13 Mark user email verified and return associated CEO business metadata if applicable
CREATE OR REPLACE FUNCTION public.auth_mark_user_email_verified(p_user_id TEXT)
RETURNS TABLE (
  user_id TEXT,
  email TEXT,
  full_name TEXT,
  portal_type TEXT,
  business_id TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
BEGIN
  UPDATE public.users u
  SET email_verified = 1,
      email_verified_at = COALESCE(u.email_verified_at, v_now),
      updated_at = v_now
  WHERE u.id = p_user_id;

  RETURN QUERY
  SELECT
    u.id AS user_id,
    u.email,
    u.full_name,
    u.portal_type,
    COALESCE(b.id, e.business_id) AS business_id
  FROM public.users u
  LEFT JOIN public.employees e ON e.user_id = u.id
  LEFT JOIN public.businesses b ON b.owner_user_id = u.id
  WHERE u.id = p_user_id
  LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_mark_user_email_verified(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_mark_user_email_verified(TEXT)
  TO hos_app_pool;

-- 4.14 Atomically register a new customer user & customer profile
CREATE OR REPLACE FUNCTION public.auth_register_customer_account(
  p_user_id TEXT,
  p_customer_id TEXT,
  p_customer_ref TEXT,
  p_email TEXT,
  p_phone TEXT,
  p_password_hash TEXT,
  p_full_name TEXT,
  p_email_verified INTEGER DEFAULT 1
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_email TEXT := LOWER(BTRIM(p_email));
BEGIN
  INSERT INTO public.users (
    id, email, phone, password_hash, full_name, portal_type, email_verified, email_verified_at, is_active
  ) VALUES (
    p_user_id,
    v_email,
    COALESCE(p_phone, ''),
    p_password_hash,
    BTRIM(p_full_name),
    'customer',
    CASE WHEN COALESCE(p_email_verified, 1) = 1 THEN 1 ELSE 0 END,
    CASE WHEN COALESCE(p_email_verified, 1) = 1 THEN NOW() ELSE NULL END,
    1
  );

  INSERT INTO public.customers (
    id, customer_ref, user_id, full_name, email, phone, phone_normalized
  ) VALUES (
    p_customer_id,
    p_customer_ref,
    p_user_id,
    BTRIM(p_full_name),
    v_email,
    COALESCE(p_phone, ''),
    COALESCE(p_phone, '')
  );

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_register_customer_account(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_register_customer_account(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER)
  TO hos_app_pool;

-- 4.15 Lookup minimal platform admin user details strictly for MFA step
CREATE OR REPLACE FUNCTION public.auth_lookup_platform_mfa_user(p_user_id TEXT)
RETURNS TABLE (
  id TEXT,
  email TEXT,
  full_name TEXT,
  portal_type TEXT,
  platform_role TEXT,
  is_active INTEGER
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT u.id, u.email, u.full_name, u.portal_type, u.platform_role, u.is_active
  FROM public.users u
  WHERE u.id = p_user_id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.auth_lookup_platform_mfa_user(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_lookup_platform_mfa_user(TEXT)
  TO hos_app_pool;

-- 4.16 Controlled NULL-business system audit writer strictly for allow-listed auth/system actions
CREATE OR REPLACE FUNCTION public.auth_record_system_audit_log(
  p_audit_id TEXT,
  p_branch_id TEXT,
  p_department_id TEXT,
  p_actor_user_id TEXT,
  p_actor_name TEXT,
  p_action TEXT,
  p_entity_type TEXT,
  p_entity_id TEXT,
  p_previous_value_json TEXT,
  p_new_value_json TEXT,
  p_device_info TEXT DEFAULT '',
  p_ip_address TEXT DEFAULT ''
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF p_action NOT IN (
    'password_reset_requested',
    'password_reset_completed',
    'password_reset_otp_completed',
    'password_changed',
    'user_password_changed',
    'employee_password_activated',
    'email_verification_completed',
    'private_file_downloaded',
    'device_sessions_revoked_others',
    'session_revoked',
    'support_ticket_created',
    'support_ticket_reopened',
    'support_attachment_uploaded',
    'support_attachment_downloaded'
  ) THEN
    RAISE EXCEPTION 'Unauthorized action for auth_record_system_audit_log: %', p_action;
  END IF;

  INSERT INTO public.audit_logs (
    id, business_id, branch_id, department_id, actor_user_id, actor_name,
    action, entity_type, entity_id, previous_value_json, new_value_json, device_info, ip_address
  ) VALUES (
    p_audit_id,
    NULL,
    NULLIF(p_branch_id, ''),
    NULLIF(p_department_id, ''),
    NULLIF(p_actor_user_id, ''),
    COALESCE(NULLIF(p_actor_name, ''), 'System'),
    p_action,
    COALESCE(NULLIF(p_entity_type, ''), 'user'),
    NULLIF(p_entity_id, ''),
    p_previous_value_json,
    p_new_value_json,
    COALESCE(p_device_info, ''),
    COALESCE(p_ip_address, '')
  );

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_record_system_audit_log(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.auth_record_system_audit_log(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
  TO hos_app_pool, hospitality_rls_enforced;

-- 4.17 System email delivery log writer strictly for business_id IS NULL transactional emails
CREATE OR REPLACE FUNCTION public.auth_record_system_email_delivery_log(
  p_log_id TEXT,
  p_subscription_id TEXT,
  p_idempotency_key TEXT,
  p_category TEXT,
  p_recipient_email TEXT,
  p_recipient_name TEXT,
  p_subject TEXT,
  p_status TEXT,
  p_provider TEXT,
  p_provider_message_id TEXT,
  p_failure_reason TEXT,
  p_sent_by_name TEXT,
  p_accepted_at TIMESTAMPTZ,
  p_failed_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
BEGIN
  INSERT INTO public.email_delivery_logs (
    id, campaign_id, business_id, contact_id, subscription_id, reminder_interval_key, idempotency_key,
    category, recipient_email, recipient_name, subject, body_html, status, provider, provider_message_id,
    failure_reason, sent_by_name, accepted_at, failed_at, created_at, updated_at
  ) VALUES (
    p_log_id,
    NULL,
    NULL,
    NULL,
    NULLIF(p_subscription_id, ''),
    '',
    p_idempotency_key,
    COALESCE(NULLIF(p_category, ''), 'general'),
    LOWER(BTRIM(p_recipient_email)),
    COALESCE(p_recipient_name, ''),
    COALESCE(p_subject, ''),
    '',
    p_status,
    COALESCE(p_provider, ''),
    COALESCE(p_provider_message_id, ''),
    COALESCE(p_failure_reason, ''),
    COALESCE(NULLIF(p_sent_by_name, ''), 'HOSPITALITY OS System'),
    p_accepted_at,
    p_failed_at,
    v_now,
    v_now
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_record_system_email_delivery_log(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.auth_record_system_email_delivery_log(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ)
  TO hos_app_pool;

-- 4.18 Lookup idempotent onboarding receipt strictly for business_registration replays
CREATE OR REPLACE FUNCTION public.onboarding_lookup_registration_receipt(p_client_tx_id TEXT)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT sr.response_json
  FROM public.sync_receipts sr
  WHERE sr.client_tx_id = p_client_tx_id
    AND sr.entity_type = 'business_registration'
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.onboarding_lookup_registration_receipt(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.onboarding_lookup_registration_receipt(TEXT)
  TO hos_app_pool;

-- 4.19 Read central QR domain configuration ONLY (never exposes platform payment/gateway keys)
CREATE OR REPLACE FUNCTION public.public_get_platform_qr_domain()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT ps.value_json
  FROM public.platform_settings ps
  WHERE ps.key = 'gnv_platform_domain'
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.public_get_platform_qr_domain()
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.public_get_platform_qr_domain()
  TO hos_app_pool;

-- 4.20 Lookup and update public email unsubscribe/preferences strictly by opaque token
CREATE OR REPLACE FUNCTION public.public_lookup_email_contact_by_token(p_token TEXT)
RETURNS TABLE (
  id TEXT,
  email TEXT,
  recipient_name TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT c.id, c.email, c.recipient_name
  FROM public.business_email_contacts c
  WHERE c.unsubscribe_token = p_token
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.public_lookup_email_contact_by_token(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.public_lookup_email_contact_by_token(TEXT)
  TO hos_app_pool;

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
  v_now TIMESTAMPTZ := NOW();
BEGIN
  RETURN QUERY
  UPDATE public.business_email_contacts c
  SET allow_product_updates = CASE WHEN COALESCE(p_allow_product_updates, 0) = 1 THEN 1 ELSE 0 END,
      allow_marketing = CASE WHEN COALESCE(p_allow_marketing, 0) = 1 THEN 1 ELSE 0 END,
      updated_at = v_now
  WHERE c.unsubscribe_token = p_token
  RETURNING c.id, c.email, c.recipient_name;
END;
$$;

REVOKE ALL ON FUNCTION public.public_update_email_preference_by_token(TEXT, INTEGER, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.public_update_email_preference_by_token(TEXT, INTEGER, INTEGER)
  TO hos_app_pool;

-- 4.21 Resolve active/temporarily-closed/archived QR table/room target strictly by QR token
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
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  (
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
    WHERE BTRIM(t.qr_token) = BTRIM(p_token)
      AND b.status = 'active'
    LIMIT 1
  )
  UNION ALL
  (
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
    WHERE BTRIM(r.qr_token) = BTRIM(p_token)
      AND r.is_active = 1
      AND b.status = 'active'
    LIMIT 1
  )
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.public_resolve_qr_target(TEXT)
  FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced;
GRANT EXECUTE ON FUNCTION public.public_resolve_qr_target(TEXT)
  TO hos_app_pool;

-- 4.22 Allow `hos_app_pool` to invoke Migration 028's pre-auth invitation lookup function
DO $$
BEGIN
  IF to_regprocedure('public.lookup_employee_invitation_by_token_hash(text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.lookup_employee_invitation_by_token_hash(TEXT) TO hos_app_pool;
  END IF;
END $$;

-- 4.23 Strict RLS on staff_notification_preferences (tenant isolation or external rider/platform self)
ALTER TABLE public.staff_notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_notification_preferences FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_staff_notification_preferences ON public.staff_notification_preferences;
CREATE POLICY tenant_isolation_staff_notification_preferences
  ON public.staff_notification_preferences
  FOR ALL TO hospitality_rls_enforced
  USING (
    (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND business_id IS NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR NULLIF(current_setting('app.is_platform_admin', true), '') = 'true'
  )
  WITH CHECK (
    (
      NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL
      AND business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      AND business_id IS NULL
      AND user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR NULLIF(current_setting('app.is_platform_admin', true), '') = 'true'
  );

COMMIT;
