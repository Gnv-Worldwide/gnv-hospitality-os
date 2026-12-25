-- HOSPITALITY OS — Migration 026: Stage 3 Enterprise Support, Complaints, Escalation, SLA & Immutable Audit History
-- Safe, additive, idempotent PostgreSQL 17 migration.
-- Preserves all Phase 6A, A, B, C and Stage 1–2 schema, RLS, triggers and data.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist; run migrations 008 and 025 before 026.';
  END IF;
END $$;

-- 1. Extend support_tickets non-destructively for severity, specialist routing, SLAs, reopens, and emergency Root overrides
ALTER TABLE public.support_tickets
  ADD COLUMN IF NOT EXISTS severity TEXT NOT NULL DEFAULT 'medium',
  ADD COLUMN IF NOT EXISTS target_role_slug TEXT NOT NULL DEFAULT 'support_admin',
  ADD COLUMN IF NOT EXISTS sla_response_due_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS first_responded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sla_warning_notified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sla_breach_notified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reopened_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_reopened_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS closed_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS incident_classification TEXT NOT NULL DEFAULT 'standard',
  ADD COLUMN IF NOT EXISTS is_emergency INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS bypass_subscription_restrictions INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS client_tx_id TEXT;

DO $$
DECLARE
  con_name TEXT;
BEGIN
  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'support_tickets'
      AND c.contype = 'c'
      AND (
        pg_get_constraintdef(c.oid) ~ '\mseverity\M'
        OR pg_get_constraintdef(c.oid) ~ '\mincident_classification\M'
        OR pg_get_constraintdef(c.oid) ~ '\mis_emergency\M'
        OR pg_get_constraintdef(c.oid) ~ '\mbypass_subscription_restrictions\M'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.support_tickets DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;

  ALTER TABLE public.support_tickets
    ADD CONSTRAINT chk_support_tickets_severity
    CHECK (severity IN ('low', 'medium', 'high', 'critical'));

  ALTER TABLE public.support_tickets
    ADD CONSTRAINT chk_support_tickets_classification
    CHECK (incident_classification IN (
      'standard',
      'operational',
      'billing_dispute',
      'technical_incident',
      'fraud_suspected',
      'security_incident',
      'platform_risk',
      'emergency_override'
    ));

  ALTER TABLE public.support_tickets
    ADD CONSTRAINT chk_support_tickets_emergency
    CHECK (is_emergency IN (0, 1));

  ALTER TABLE public.support_tickets
    ADD CONSTRAINT chk_support_tickets_bypass_sub
    CHECK (bypass_subscription_restrictions IN (0, 1));
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_support_tickets_user_client_tx
  ON public.support_tickets(user_id, client_tx_id)
  WHERE client_tx_id IS NOT NULL AND client_tx_id != '';

CREATE INDEX IF NOT EXISTS idx_support_tickets_sla
  ON public.support_tickets(status, sla_due_at, sla_response_due_at);

CREATE INDEX IF NOT EXISTS idx_support_tickets_role_route
  ON public.support_tickets(target_role_slug, status, updated_at DESC);

-- 2. Extend support_ticket_attachments cleanly for direct business attribution & storage provider tracking
ALTER TABLE public.support_ticket_attachments
  ADD COLUMN IF NOT EXISTS business_id TEXT REFERENCES public.businesses(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'local_encrypted';

UPDATE public.support_ticket_attachments a
SET business_id = st.business_id
FROM public.support_tickets st
WHERE st.id = a.ticket_id
  AND a.business_id IS NULL
  AND st.business_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ticket_attachments_biz
  ON public.support_ticket_attachments(business_id, ticket_id);

-- Enforce ticket_parties visibility directly inside support_ticket_attachments RLS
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
            st.business_id = NULLIF(current_setting('app.current_business_id', true), '')
            OR (NULLIF(current_setting('app.current_business_id', true), '') IS NULL AND st.business_id IS NULL)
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
            st.business_id = NULLIF(current_setting('app.current_business_id', true), '')
            OR (NULLIF(current_setting('app.current_business_id', true), '') IS NULL AND st.business_id IS NULL)
          )
      )
    )
  );

-- 3. Tighten support_ticket_escalations RLS strictly to platform administration context
DROP POLICY IF EXISTS tenant_or_platform_support_ticket_escalations ON public.support_ticket_escalations;
DROP POLICY IF EXISTS platform_admin_only_support_ticket_escalations ON public.support_ticket_escalations;
CREATE POLICY platform_admin_only_support_ticket_escalations ON public.support_ticket_escalations
  FOR ALL TO hospitality_rls_enforced
  USING (current_setting('app.is_platform_admin', true) = 'true')
  WITH CHECK (current_setting('app.is_platform_admin', true) = 'true');

-- 4. Append-only immutable support_ticket_events table
CREATE TABLE IF NOT EXISTS public.support_ticket_events (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES public.support_tickets(id) ON DELETE RESTRICT,
  business_id TEXT REFERENCES public.businesses(id) ON DELETE CASCADE,
  actor_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  actor_role TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'ticket_parties' CHECK (visibility IN ('ticket_parties', 'internal_only')),
  from_status TEXT NOT NULL DEFAULT '',
  to_status TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ticket_events_ticket_created
  ON public.support_ticket_events(ticket_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_ticket_events_biz_vis
  ON public.support_ticket_events(business_id, visibility, created_at DESC);

CREATE OR REPLACE FUNCTION public.prevent_support_ticket_event_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Support ticket event history is immutable: % not permitted on %', TG_OP, TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trg_support_ticket_events_immutable ON public.support_ticket_events;
CREATE TRIGGER trg_support_ticket_events_immutable
  BEFORE UPDATE OR DELETE ON public.support_ticket_events
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_support_ticket_event_mutation();

REVOKE ALL ON TABLE public.support_ticket_events FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.support_ticket_events FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.support_ticket_events FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.support_ticket_events FROM service_role;
  END IF;
END $$;

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.support_ticket_events FROM hospitality_rls_enforced;
GRANT SELECT, INSERT ON TABLE public.support_ticket_events TO hospitality_rls_enforced;

ALTER TABLE public.support_ticket_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_ticket_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_or_platform_support_ticket_events ON public.support_ticket_events;
CREATE POLICY tenant_or_platform_support_ticket_events ON public.support_ticket_events
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      visibility = 'ticket_parties'
      AND (
        business_id = NULLIF(current_setting('app.current_business_id', true), '')
        OR (NULLIF(current_setting('app.current_business_id', true), '') IS NULL AND business_id IS NULL)
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      visibility = 'ticket_parties'
      AND (
        business_id = NULLIF(current_setting('app.current_business_id', true), '')
        OR (NULLIF(current_setting('app.current_business_id', true), '') IS NULL AND business_id IS NULL)
      )
    )
  );

-- 5. Configurable SLA target policies by category & severity
CREATE TABLE IF NOT EXISTS public.support_sla_policies (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  first_response_minutes INTEGER NOT NULL CHECK (first_response_minutes >= 5),
  resolution_minutes INTEGER NOT NULL CHECK (resolution_minutes >= 15),
  warning_threshold_pct INTEGER NOT NULL DEFAULT 75 CHECK (warning_threshold_pct BETWEEN 50 AND 95),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  updated_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (category, severity)
);

REVOKE ALL ON TABLE public.support_sla_policies FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.support_sla_policies FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.support_sla_policies FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.support_sla_policies FROM service_role;
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE ON TABLE public.support_sla_policies TO hospitality_rls_enforced;
ALTER TABLE public.support_sla_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_sla_policies FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sla_policies_read_all ON public.support_sla_policies;
CREATE POLICY sla_policies_read_all ON public.support_sla_policies
  FOR SELECT TO hospitality_rls_enforced
  USING (true);

DROP POLICY IF EXISTS sla_policies_admin_write ON public.support_sla_policies;
CREATE POLICY sla_policies_admin_write ON public.support_sla_policies
  FOR ALL TO hospitality_rls_enforced
  USING (current_setting('app.is_platform_admin', true) = 'true')
  WITH CHECK (current_setting('app.is_platform_admin', true) = 'true');

INSERT INTO public.support_sla_policies (id, category, severity, first_response_minutes, resolution_minutes, warning_threshold_pct, is_active)
VALUES
  ('sla_def_low', 'default', 'low', 480, 2880, 75, 1),
  ('sla_def_med', 'default', 'medium', 240, 1440, 75, 1),
  ('sla_def_high', 'default', 'high', 60, 480, 75, 1),
  ('sla_def_crit', 'default', 'critical', 15, 240, 75, 1),
  ('sla_sec_high', 'security', 'high', 15, 120, 75, 1),
  ('sla_sec_crit', 'security', 'critical', 10, 60, 75, 1),
  ('sla_frd_high', 'fraud', 'high', 15, 120, 75, 1),
  ('sla_frd_crit', 'fraud', 'critical', 10, 60, 75, 1),
  ('sla_bil_high', 'billing', 'high', 45, 360, 75, 1),
  ('sla_tech_crit', 'technical', 'critical', 15, 180, 75, 1)
ON CONFLICT (category, severity) DO NOTHING;

-- 6. Harden subscription_notifications & email_delivery_logs RLS for strict pooled NOBYPASSRLS enforcement
REVOKE ALL ON TABLE public.subscription_notifications FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.subscription_notifications FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.subscription_notifications FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.subscription_notifications FROM service_role;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.subscription_notifications TO hospitality_rls_enforced;
ALTER TABLE public.subscription_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_sub_notifications ON public.subscription_notifications;
CREATE POLICY tenant_isolation_sub_notifications ON public.subscription_notifications
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  );

REVOKE ALL ON TABLE public.email_delivery_logs FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.email_delivery_logs FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.email_delivery_logs FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.email_delivery_logs FROM service_role;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.email_delivery_logs TO hospitality_rls_enforced;
ALTER TABLE public.email_delivery_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_delivery_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_email_delivery_logs ON public.email_delivery_logs;
CREATE POLICY tenant_isolation_email_delivery_logs ON public.email_delivery_logs
  FOR ALL TO hospitality_rls_enforced
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
    OR (
      business_id IS NULL
      AND NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    )
  );

COMMIT;
