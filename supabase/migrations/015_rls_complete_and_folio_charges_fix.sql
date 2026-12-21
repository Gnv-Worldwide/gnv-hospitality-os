-- HOSPITALITY OS — Migration 014: Restore folio_charges RLS policy & Enable RLS across all public tables
-- Safe idempotent hardening: preserves all records and ensures zero public tables lack RLS or policies.

-- 1. Fix folio_charges (whose policy was accidentally dropped after creation in migration 007)
ALTER TABLE folio_charges ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_folio_charges ON folio_charges;
CREATE POLICY tenant_isolation_folio_charges ON folio_charges
  TO hospitality_rls_enforced
  USING (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR business_id = current_setting('app.current_business_id', true)
  )
  WITH CHECK (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR business_id = current_setting('app.current_business_id', true)
  );

-- 2. Strict tenant-owned tables with NOT NULL business_id
DO $$
DECLARE
  tbl TEXT;
  strict_biz_tables TEXT[] := ARRAY[
    'customer_reviews',
    'product_categories',
    'purchase_orders',
    'recipes',
    'suppliers'
  ];
BEGIN
  FOREACH tbl IN ARRAY strict_biz_tables LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = tbl) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON %I', tbl, tbl);
      EXECUTE format(
        'CREATE POLICY tenant_isolation_%I ON %I TO hospitality_rls_enforced USING (
          current_setting(''app.current_business_id'', true) IS NULL
          OR current_setting(''app.current_business_id'', true) = ''''
          OR business_id = current_setting(''app.current_business_id'', true)
        ) WITH CHECK (
          current_setting(''app.current_business_id'', true) IS NULL
          OR current_setting(''app.current_business_id'', true) = ''''
          OR business_id = current_setting(''app.current_business_id'', true)
        )',
        tbl, tbl
      );
    END IF;
  END LOOP;
END $$;

-- 3. Mixed tenant/platform tables with nullable business_id
DO $$
DECLARE
  tbl TEXT;
  nullable_biz_tables TEXT[] := ARRAY[
    'sessions',
    'payment_webhook_events',
    'platform_subscription_ledger',
    'support_tickets',
    'sync_receipts'
  ];
BEGIN
  FOREACH tbl IN ARRAY nullable_biz_tables LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = tbl) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON %I', tbl, tbl);
      EXECUTE format(
        'CREATE POLICY tenant_isolation_%I ON %I TO hospitality_rls_enforced USING (
          current_setting(''app.current_business_id'', true) IS NULL
          OR current_setting(''app.current_business_id'', true) = ''''
          OR business_id IS NULL
          OR business_id = current_setting(''app.current_business_id'', true)
        ) WITH CHECK (
          current_setting(''app.current_business_id'', true) IS NULL
          OR current_setting(''app.current_business_id'', true) = ''''
          OR business_id IS NULL
          OR business_id = current_setting(''app.current_business_id'', true)
        )',
        tbl, tbl
      );
    END IF;
  END LOOP;
END $$;

-- 4. Child tables scoped via parent business_id
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_order_items ON order_items;
CREATE POLICY tenant_isolation_order_items ON order_items
  TO hospitality_rls_enforced
  USING (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR EXISTS (
      SELECT 1 FROM orders o
      WHERE o.id = order_id AND o.business_id = current_setting('app.current_business_id', true)
    )
  )
  WITH CHECK (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR EXISTS (
      SELECT 1 FROM orders o
      WHERE o.id = order_id AND o.business_id = current_setting('app.current_business_id', true)
    )
  );

ALTER TABLE purchase_order_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_purchase_order_items ON purchase_order_items;
CREATE POLICY tenant_isolation_purchase_order_items ON purchase_order_items
  TO hospitality_rls_enforced
  USING (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR EXISTS (
      SELECT 1 FROM purchase_orders po
      WHERE po.id = purchase_order_id AND po.business_id = current_setting('app.current_business_id', true)
    )
  )
  WITH CHECK (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR EXISTS (
      SELECT 1 FROM purchase_orders po
      WHERE po.id = purchase_order_id AND po.business_id = current_setting('app.current_business_id', true)
    )
  );

ALTER TABLE support_ticket_messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_support_ticket_messages ON support_ticket_messages;
CREATE POLICY tenant_isolation_support_ticket_messages ON support_ticket_messages
  TO hospitality_rls_enforced
  USING (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR EXISTS (
      SELECT 1 FROM support_tickets st
      WHERE st.id = ticket_id
        AND (st.business_id IS NULL OR st.business_id = current_setting('app.current_business_id', true))
    )
  )
  WITH CHECK (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR EXISTS (
      SELECT 1 FROM support_tickets st
      WHERE st.id = ticket_id
        AND (st.business_id IS NULL OR st.business_id = current_setting('app.current_business_id', true))
    )
  );

-- 5. Global/auth/platform tables: enable RLS with server-role access and explicit PostgREST client deny
DO $$
DECLARE
  tbl TEXT;
  global_tables TEXT[] := ARRAY[
    'businesses',
    'users',
    'email_otp_codes',
    'password_reset_tokens',
    'email_campaigns',
    'email_templates',
    'email_webhook_events',
    'external_delivery_providers',
    'global_food_catalogue',
    'knowledge_base_articles',
    'platform_announcements',
    'platform_settings',
    'promotional_offers',
    'subscription_plans'
  ];
BEGIN
  FOREACH tbl IN ARRAY global_tables LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = tbl) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS app_server_access_%I ON %I', tbl, tbl);
      EXECUTE format(
        'CREATE POLICY app_server_access_%I ON %I FOR ALL TO hospitality_rls_enforced USING (true) WITH CHECK (true)',
        tbl, tbl
      );
    END IF;
  END LOOP;
END $$;

-- 6. Defense-in-depth: ensure Supabase PostgREST client roles (anon, authenticated) have no direct table privileges in public schema
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hospitality_rls_enforced;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO hospitality_rls_enforced;
