-- Migration 024: Mandatory CEO Maintenance Approval Workflow
-- Adds department/asset/urgency/quotation/budget governance columns to maintenance_requests,
-- plus tenant-isolated maintenance_attachments, maintenance_expenses, and maintenance_events tables.

BEGIN;

ALTER TABLE public.maintenance_requests
  ADD COLUMN IF NOT EXISTS department_id TEXT REFERENCES public.departments(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS asset_type TEXT NOT NULL DEFAULT 'general'
    CHECK (asset_type IN ('room', 'equipment', 'facility', 'general')),
  ADD COLUMN IF NOT EXISTS equipment_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS urgency TEXT NOT NULL DEFAULT 'normal'
    CHECK (urgency IN ('low', 'normal', 'high', 'critical')),
  ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'pending_ceo_approval'
    CHECK (approval_status IN (
      'pending_ceo_approval',
      'info_requested',
      'approved',
      'rejected',
      'budget_revision_requested'
    )),
  ADD COLUMN IF NOT EXISTS estimated_cost DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS approved_budget DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS actual_cost_spent DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS vendor_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS quotation_ref TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS ceo_decision_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS ceo_decision_by_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS ceo_decision_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ceo_comments TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS info_request_note TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS info_response_note TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS revised_budget_requested DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS revised_budget_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS completion_notes TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS completed_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL;

-- Backfill legacy fields cleanly without touching active/pending tickets' approval requirement
UPDATE public.maintenance_requests
   SET estimated_cost = cost_estimate
 WHERE estimated_cost = 0 AND cost_estimate > 0;

UPDATE public.maintenance_requests
   SET urgency = CASE WHEN priority = 'medium' THEN 'normal' ELSE priority END
 WHERE urgency = 'normal' AND priority IN ('low', 'high', 'critical');

UPDATE public.maintenance_requests
   SET approval_status = 'approved',
       ceo_comments = COALESCE(NULLIF(ceo_comments, ''), 'Pre-governance historical resolved maintenance ticket')
 WHERE status IN ('resolved', 'closed')
   AND approval_status = 'pending_ceo_approval'
   AND ceo_decision_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_maintenance_biz_approval
  ON public.maintenance_requests(business_id, approval_status, urgency, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_maintenance_biz_branch
  ON public.maintenance_requests(business_id, branch_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.maintenance_attachments (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES public.branches(id) ON DELETE RESTRICT,
  maintenance_request_id TEXT NOT NULL REFERENCES public.maintenance_requests(id) ON DELETE CASCADE,
  attachment_type TEXT NOT NULL DEFAULT 'photo'
    CHECK (attachment_type IN ('photo', 'video', 'document', 'quotation', 'invoice', 'receipt', 'completion_report')),
  file_name TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT '',
  file_size_bytes BIGINT NOT NULL DEFAULT 0,
  storage_provider TEXT NOT NULL DEFAULT 'local_encrypted',
  storage_path TEXT NOT NULL DEFAULT '',
  url_or_key TEXT NOT NULL DEFAULT '',
  uploaded_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  uploaded_by_name TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mnt_attachments_req
  ON public.maintenance_attachments(business_id, maintenance_request_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.maintenance_expenses (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES public.branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES public.departments(id) ON DELETE SET NULL,
  maintenance_request_id TEXT NOT NULL REFERENCES public.maintenance_requests(id) ON DELETE CASCADE,
  expense_id TEXT REFERENCES public.expenses(id) ON DELETE SET NULL,
  description TEXT NOT NULL,
  vendor_name TEXT NOT NULL DEFAULT '',
  invoice_ref TEXT NOT NULL DEFAULT '',
  amount DOUBLE PRECISION NOT NULL CHECK (amount > 0),
  payment_method TEXT NOT NULL DEFAULT 'cash',
  expense_date TEXT NOT NULL DEFAULT '',
  receipt_attachment_id TEXT REFERENCES public.maintenance_attachments(id) ON DELETE SET NULL,
  recorded_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  recorded_by_name TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mnt_expenses_req
  ON public.maintenance_expenses(business_id, maintenance_request_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.maintenance_events (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES public.branches(id) ON DELETE RESTRICT,
  maintenance_request_id TEXT NOT NULL REFERENCES public.maintenance_requests(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  actor_role TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mnt_events_req
  ON public.maintenance_events(business_id, maintenance_request_id, created_at ASC);

ALTER TABLE public.expenses
  ADD COLUMN IF NOT EXISTS maintenance_request_id TEXT REFERENCES public.maintenance_requests(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_expenses_mnt_req
  ON public.expenses(business_id, maintenance_request_id);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['maintenance_requests', 'maintenance_attachments', 'maintenance_expenses', 'maintenance_events']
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
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO hospitality_rls_enforced', tbl);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON public.%I FOR ALL TO hospitality_rls_enforced USING (business_id = NULLIF(current_setting(''app.current_business_id'', true), '''')) WITH CHECK (business_id = NULLIF(current_setting(''app.current_business_id'', true), ''''))',
      tbl,
      tbl
    );
  END LOOP;
END $$;

COMMIT;
