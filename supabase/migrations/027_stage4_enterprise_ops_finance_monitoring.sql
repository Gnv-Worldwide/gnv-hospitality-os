-- 027: Stage 4 Enterprise Business Ops, Subscription & Licence Lifecycle,
-- Financial Intelligence, Reconciliation & Platform Monitoring
-- Additive, idempotent, PostgreSQL 17.12 compatible, strict FORCE ROW LEVEL SECURITY, NOBYPASSRLS safe.
-- Do NOT execute against production automatically; applied via controlled release process only.

BEGIN;

-- =============================================================================
-- 1. STAGE 4A: BUSINESS PROFILE & ENTERPRISE VERIFICATION WORKFLOW
-- =============================================================================
ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS verification_submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS verification_reviewed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS verification_reviewed_by TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS verification_rejection_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS verification_notes TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS verification_checklist_json TEXT NOT NULL DEFAULT '{}';

DO $$
DECLARE
  con_name TEXT;
BEGIN
  FOR con_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.businesses'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%verification_status%'
  LOOP
    EXECUTE format('ALTER TABLE public.businesses DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;
  ALTER TABLE public.businesses
    ADD CONSTRAINT chk_businesses_verification_status
    CHECK (verification_status IN ('unverified','pending','submitted','under_review','additional_info_required','verified','rejected'));
END $$;

ALTER TABLE public.business_profiles
  ADD COLUMN IF NOT EXISTS registered_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS trading_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS registration_number TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS authorized_representatives_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS public.business_verification_documents (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  document_type TEXT NOT NULL CHECK (document_type IN ('cac_certificate','tin_certificate','director_id','address_proof','operating_licence','other')),
  document_title TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  file_size_bytes BIGINT NOT NULL DEFAULT 0,
  storage_provider TEXT NOT NULL DEFAULT 'local_encrypted',
  storage_key TEXT NOT NULL,
  sha256_digest TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','under_review','approved','rejected','info_requested')),
  reviewer_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  reviewer_notes TEXT NOT NULL DEFAULT '',
  uploaded_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_biz_verif_docs_biz ON public.business_verification_documents(business_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.business_verification_history (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL,
  action TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  checklist_json TEXT NOT NULL DEFAULT '{}',
  actor_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_biz_verif_hist_biz ON public.business_verification_history(business_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.prevent_biz_verification_history_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Business verification history records are immutable';
END;
$$;

DROP TRIGGER IF EXISTS trg_biz_verif_history_immutable ON public.business_verification_history;
CREATE TRIGGER trg_biz_verif_history_immutable
  BEFORE UPDATE OR DELETE ON public.business_verification_history
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_biz_verification_history_mutation();

-- =============================================================================
-- 2. STAGE 4B: SUBSCRIPTION & LICENCE LIFECYCLE IMPROVEMENTS
-- =============================================================================
ALTER TABLE public.subscription_plans
  ADD COLUMN IF NOT EXISTS billing_interval TEXT NOT NULL DEFAULT 'annual' CHECK (billing_interval IN ('monthly','quarterly','annual')),
  ADD COLUMN IF NOT EXISTS trial_duration_days INTEGER NOT NULL DEFAULT 7,
  ADD COLUMN IF NOT EXISTS max_storage_mb INTEGER NOT NULL DEFAULT 2048,
  ADD COLUMN IF NOT EXISTS restricted_modules_json TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS upgrade_policy TEXT NOT NULL DEFAULT 'immediate_prorated',
  ADD COLUMN IF NOT EXISTS downgrade_policy TEXT NOT NULL DEFAULT 'end_of_cycle';

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS billing_interval TEXT NOT NULL DEFAULT 'annual';

ALTER TABLE public.licences
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS revocation_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS renewal_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_validated_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.subscription_refund_requests (
  id TEXT PRIMARY KEY,
  refund_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES public.subscriptions(id) ON DELETE SET NULL,
  invoice_id TEXT NOT NULL REFERENCES public.subscription_invoices(id) ON DELETE CASCADE,
  payment_id TEXT NOT NULL REFERENCES public.subscription_payments(id) ON DELETE CASCADE,
  requested_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  requested_by_name TEXT NOT NULL DEFAULT '',
  reviewed_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_by_name TEXT NOT NULL DEFAULT '',
  refund_amount DOUBLE PRECISION NOT NULL CHECK (refund_amount > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  reason TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  provider_refund_ref TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','approved','processing','completed','rejected','failed')),
  provider_response_json TEXT NOT NULL DEFAULT '{}',
  revoke_licence INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sub_refund_requests_biz ON public.subscription_refund_requests(business_id, status, created_at DESC);

-- =============================================================================
-- 3. STAGE 4C: GNV FINANCIAL LEDGER & RECONCILIATION
-- =============================================================================
ALTER TABLE public.platform_subscription_ledger
  ADD COLUMN IF NOT EXISTS subscription_id TEXT REFERENCES public.subscriptions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS invoice_id TEXT REFERENCES public.subscription_invoices(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS payment_id TEXT REFERENCES public.subscription_payments(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS entry_type TEXT NOT NULL DEFAULT 'charge' CHECK (entry_type IN ('charge','refund','adjustment')),
  ADD COLUMN IF NOT EXISTS reconciliation_status TEXT NOT NULL DEFAULT 'unreconciled' CHECK (reconciliation_status IN ('unreconciled','matched','mismatch','manual_reconciled')),
  ADD COLUMN IF NOT EXISTS reconciled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reconciled_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS refund_ref TEXT NOT NULL DEFAULT '';

DO $$
DECLARE
  con_name TEXT;
BEGIN
  FOR con_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.platform_subscription_ledger'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
      AND pg_get_constraintdef(oid) NOT ILIKE '%reconciliation_status%'
  LOOP
    EXECUTE format('ALTER TABLE public.platform_subscription_ledger DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;
  ALTER TABLE public.platform_subscription_ledger
    ADD CONSTRAINT chk_platform_sub_ledger_status
    CHECK (status IN ('pending','paid','failed','refunded'));
END $$;

CREATE OR REPLACE FUNCTION public.prevent_platform_ledger_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Platform subscription financial ledger records cannot be deleted';
END;
$$;

DROP TRIGGER IF EXISTS trg_platform_ledger_no_delete ON public.platform_subscription_ledger;
CREATE TRIGGER trg_platform_ledger_no_delete
  BEFORE DELETE ON public.platform_subscription_ledger
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_platform_ledger_delete();

ALTER TABLE public.payment_webhook_events
  ADD COLUMN IF NOT EXISTS event_type TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS provider_event_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS signature_valid INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS error_message TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS replayed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS replayed_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.gnv_reconciliation_records (
  id TEXT PRIMARY KEY,
  reconciliation_ref TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL DEFAULT 'platform_subscription',
  business_id TEXT REFERENCES public.businesses(id) ON DELETE SET NULL,
  invoice_id TEXT REFERENCES public.subscription_invoices(id) ON DELETE SET NULL,
  payment_id TEXT REFERENCES public.subscription_payments(id) ON DELETE SET NULL,
  webhook_event_id TEXT REFERENCES public.payment_webhook_events(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT '',
  provider_ref TEXT NOT NULL DEFAULT '',
  expected_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  confirmed_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  discrepancy_type TEXT NOT NULL CHECK (discrepancy_type IN ('matched','missing_internal','missing_provider','amount_mismatch','duplicate_webhook','status_mismatch','manual_adjustment')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','ignored')),
  resolution_notes TEXT NOT NULL DEFAULT '',
  reconciled_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  reconciled_by_name TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_gnv_recon_status ON public.gnv_reconciliation_records(status, discrepancy_type, created_at DESC);

-- =============================================================================
-- 4. STAGE 4E: PLATFORM HEALTH MONITORING, INCIDENTS & ALERTS
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.platform_health_snapshots (
  id TEXT PRIMARY KEY,
  verdict TEXT NOT NULL CHECK (verdict IN ('healthy','degraded','critical')),
  db_latency_ms INTEGER NOT NULL DEFAULT 0,
  db_ok INTEGER NOT NULL DEFAULT 1,
  storage_ok INTEGER NOT NULL DEFAULT 1,
  email_queue_failed INTEGER NOT NULL DEFAULT 0,
  webhook_failed_24h INTEGER NOT NULL DEFAULT 0,
  cron_overdue INTEGER NOT NULL DEFAULT 0,
  details_json TEXT NOT NULL DEFAULT '{}',
  recorded_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_platform_health_snap_created ON public.platform_health_snapshots(created_at DESC);

CREATE TABLE IF NOT EXISTS public.platform_incidents (
  id TEXT PRIMARY KEY,
  incident_ref TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL CHECK (category IN ('database','storage','email','webhook','cron','security','auth','api','billing')),
  severity TEXT NOT NULL DEFAULT 'sev3_medium' CHECK (severity IN ('sev4_low','sev3_medium','sev2_high','sev1_critical')),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  affected_subsystems_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','investigating','identified','monitoring','resolved')),
  assigned_team TEXT NOT NULL DEFAULT 'technical_support',
  assigned_to_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  opened_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  resolved_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  resolution_summary TEXT NOT NULL DEFAULT '',
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_platform_incidents_status ON public.platform_incidents(status, severity, detected_at DESC);

CREATE TABLE IF NOT EXISTS public.platform_incident_events (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES public.platform_incidents(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  actor_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_platform_incident_events_inc ON public.platform_incident_events(incident_id, created_at ASC);

CREATE OR REPLACE FUNCTION public.prevent_platform_incident_event_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Platform incident timeline records are immutable';
END;
$$;

DROP TRIGGER IF EXISTS trg_platform_incident_events_immutable ON public.platform_incident_events;
CREATE TRIGGER trg_platform_incident_events_immutable
  BEFORE UPDATE OR DELETE ON public.platform_incident_events
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_platform_incident_event_mutation();

CREATE TABLE IF NOT EXISTS public.platform_alerts (
  id TEXT PRIMARY KEY,
  alert_ref TEXT NOT NULL UNIQUE,
  alert_domain TEXT NOT NULL CHECK (alert_domain IN ('security','operational')),
  alert_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high','critical')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  source_entity_type TEXT NOT NULL DEFAULT '',
  source_entity_id TEXT NOT NULL DEFAULT '',
  business_id TEXT REFERENCES public.businesses(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved','dismissed')),
  acknowledged_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  resolved_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  resolution_notes TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_platform_alerts_status ON public.platform_alerts(alert_domain, status, severity, detected_at DESC);

-- =============================================================================
-- 5. STRICT FORCE ROW LEVEL SECURITY & PRIVILEGE HARDENING
-- =============================================================================
DO $$
DECLARE
  tbl TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist.';
  END IF;

  -- Tenant + Platform Admin strict tables
  FOREACH tbl IN ARRAY ARRAY[
    'business_verification_documents',
    'business_verification_history',
    'subscription_refund_requests',
    'platform_subscription_ledger'
  ]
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

    IF tbl IN ('business_verification_history', 'platform_subscription_ledger') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO hospitality_rls_enforced', tbl);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO hospitality_rls_enforced', tbl);
    END IF;

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_platform_subscription_ledger ON public.%I', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_or_platform_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY tenant_or_platform_%I ON public.%I FOR ALL TO hospitality_rls_enforced USING (current_setting(''app.is_platform_admin'', true) = ''true'' OR business_id = NULLIF(current_setting(''app.current_business_id'', true), '''')) WITH CHECK (current_setting(''app.is_platform_admin'', true) = ''true'' OR business_id = NULLIF(current_setting(''app.current_business_id'', true), ''''))',
      tbl,
      tbl
    );
  END LOOP;

  -- Platform Admin Exclusive strict tables
  FOREACH tbl IN ARRAY ARRAY[
    'gnv_reconciliation_records',
    'platform_health_snapshots',
    'platform_incidents',
    'platform_incident_events',
    'platform_alerts'
  ]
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

    IF tbl IN ('platform_incident_events', 'platform_health_snapshots') THEN
      EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO hospitality_rls_enforced', tbl);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO hospitality_rls_enforced', tbl);
    END IF;

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS platform_admin_only_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY platform_admin_only_%I ON public.%I FOR ALL TO hospitality_rls_enforced USING (current_setting(''app.is_platform_admin'', true) = ''true'') WITH CHECK (current_setting(''app.is_platform_admin'', true) = ''true'')',
      tbl,
      tbl
    );
  END LOOP;
END $$;

-- Harmonize SaaS subscription & branch/profile RLS policies for platform admin reads inside withPlatformAdminTransaction
DROP POLICY IF EXISTS tenant_isolation_subscriptions ON public.subscriptions;
CREATE POLICY tenant_isolation_subscriptions ON public.subscriptions
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  );

DROP POLICY IF EXISTS tenant_isolation_licences ON public.licences;
CREATE POLICY tenant_isolation_licences ON public.licences
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  );

DROP POLICY IF EXISTS tenant_isolation_sub_invoices ON public.subscription_invoices;
CREATE POLICY tenant_isolation_sub_invoices ON public.subscription_invoices
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  );

DROP POLICY IF EXISTS tenant_isolation_sub_payments ON public.subscription_payments;
CREATE POLICY tenant_isolation_sub_payments ON public.subscription_payments
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  );

DROP POLICY IF EXISTS tenant_isolation_payment_webhook_events ON public.payment_webhook_events;
CREATE POLICY tenant_isolation_payment_webhook_events ON public.payment_webhook_events
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  );

-- Synchronize built-in platform_roles permission defaults for Stage 4 without touching custom L3 roles
UPDATE public.platform_roles
SET permissions_json = '["business.view","business.verify","business.restrict","business.suspend","business.activate","business.archive","business.delete.request","business.delete.approve","business.support_access","subscription.view","subscription.manage","billing.view","billing.manage","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","support.kb.manage","staff.view","staff.invite","staff.manage","staff.transfer","staff.sessions.revoke","admin.create","admin.manage","roles.manage","audit.view","fraud.flag","fraud.investigate","platform.settings.manage","platform.health.view","platform.emails.view","platform.emails.manage","analytics.view","finance.reconcile","monitoring.manage","compliance.manage","root.override"]',
    updated_at = NOW()
WHERE id = 'role_root_admin' AND is_system = 1;

UPDATE public.platform_roles
SET permissions_json = '["business.view","business.verify","business.restrict","business.suspend","business.activate","business.archive","business.delete.request","business.support_access","subscription.view","subscription.manage","billing.view","billing.manage","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","support.kb.manage","staff.view","staff.invite","staff.manage","staff.sessions.revoke","roles.manage","audit.view","fraud.flag","fraud.investigate","platform.settings.manage","platform.health.view","platform.emails.view","platform.emails.manage","analytics.view","finance.reconcile","monitoring.manage","compliance.manage"]',
    updated_at = NOW()
WHERE id = 'role_super_admin' AND is_system = 1;

UPDATE public.platform_roles
SET permissions_json = '["business.view","business.verify","business.support_access","compliance.manage","analytics.view","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate"]',
    updated_at = NOW()
WHERE id = 'role_operations_admin' AND is_system = 1;

UPDATE public.platform_roles
SET permissions_json = '["business.view","subscription.view","billing.view","finance.reconcile","analytics.view","support.ticket.view","support.ticket.resolve","support.ticket.escalate"]',
    updated_at = NOW()
WHERE id = 'role_billing_admin' AND is_system = 1;

UPDATE public.platform_roles
SET permissions_json = '["business.view","business.support_access","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","platform.health.view","monitoring.manage"]',
    updated_at = NOW()
WHERE id = 'role_technical_support' AND is_system = 1;

COMMIT;
