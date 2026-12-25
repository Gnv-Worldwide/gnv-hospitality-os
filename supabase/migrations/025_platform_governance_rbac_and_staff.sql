-- HOSPITALITY OS — MIGRATION 025
-- STAGE 1: GNV ROOT CONTROL, PLATFORM RBAC, SPECIALIST HIERARCHY, MFA & GOVERNANCE FOUNDATIONS
-- Safe, additive, idempotent migration preserving all existing business, user, subscription,
-- financial, audit-log, archived-business, and Storage records.
-- Do NOT execute automatically at runtime startup; review and run against staging before production.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Platform Roles Registry (Exact 3-Tier Hierarchy: Level 1 Root, Level 2 Super Admin [Single Rank], Level 3 Specialists)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.platform_roles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  hierarchy_level INTEGER NOT NULL CHECK (hierarchy_level IN (1, 2, 3)),
  permissions_json TEXT NOT NULL DEFAULT '[]',
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce single Root Admin role and single Level 2 Super Admin system rank at DB level
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_roles_single_root
  ON public.platform_roles(hierarchy_level)
  WHERE hierarchy_level = 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_roles_single_super_rank
  ON public.platform_roles(hierarchy_level)
  WHERE hierarchy_level = 2;

CREATE INDEX IF NOT EXISTS idx_platform_roles_level_active
  ON public.platform_roles(hierarchy_level, is_active);

-- Enforce single Root Admin user invariant across public.users
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_active_root_admin
  ON public.users(platform_role)
  WHERE portal_type = 'platform_admin' AND platform_role = 'root_admin' AND is_active = 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_root_admin_lock
  ON public.users(platform_role)
  WHERE portal_type = 'platform_admin' AND platform_role = 'root_admin';

-- Seed the exact 6 built-in system roles idempotently:
-- Level 1: root_admin
-- Level 2: super_admin (ONE rank only)
-- Level 3: support_admin, operations_admin, billing_admin, technical_support
INSERT INTO public.platform_roles (id, slug, name, description, hierarchy_level, permissions_json, is_system, is_active)
VALUES
  (
    'role_root_admin',
    'root_admin',
    'Root Admin',
    'Level 1 Platform Owner with ultimate governance, Super Admin management, permanent deletion approval, and system override authority.',
    1,
    '["business.view","business.verify","business.restrict","business.suspend","business.activate","business.archive","business.delete.request","business.delete.approve","business.support_access","subscription.view","subscription.manage","billing.view","billing.manage","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","support.kb.manage","staff.view","staff.invite","staff.manage","staff.transfer","staff.sessions.revoke","admin.create","admin.manage","roles.manage","audit.view","fraud.flag","fraud.investigate","platform.settings.manage","platform.health.view","platform.emails.view","platform.emails.manage","root.override"]',
    1,
    1
  ),
  (
    'role_super_admin',
    'super_admin',
    'Super Admin',
    'Level 2 Senior Platform Administrator managing platform operations and subordinate Level 3 specialist teams.',
    2,
    '["business.view","business.verify","business.restrict","business.suspend","business.activate","business.archive","business.delete.request","business.support_access","subscription.view","subscription.manage","billing.view","billing.manage","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","support.kb.manage","staff.view","staff.invite","staff.manage","staff.sessions.revoke","roles.manage","audit.view","fraud.flag","fraud.investigate","platform.settings.manage","platform.health.view","platform.emails.view","platform.emails.manage"]',
    1,
    1
  ),
  (
    'role_support_admin',
    'support_admin',
    'Support Admin',
    'Level 3 Specialist handling business complaints, account issues, and routine customer and business support.',
    3,
    '["business.view","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate"]',
    1,
    1
  ),
  (
    'role_operations_admin',
    'operations_admin',
    'Operations Admin',
    'Level 3 Specialist handling business onboarding, verification reviews, and operational quality checks.',
    3,
    '["business.view","business.verify","support.ticket.view","support.ticket.resolve","support.ticket.escalate"]',
    1,
    1
  ),
  (
    'role_billing_admin',
    'billing_admin',
    'Billing Admin',
    'Level 3 Specialist handling subscription inquiries, invoices, and payment complaint resolution.',
    3,
    '["business.view","subscription.view","billing.view","support.ticket.view","support.ticket.resolve","support.ticket.escalate"]',
    1,
    1
  ),
  (
    'role_technical_support',
    'technical_support',
    'Technical Support',
    'Level 3 Specialist handling technical troubleshooting, software defect investigation, and technical escalations.',
    3,
    '["business.view","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","platform.health.view"]',
    1,
    1
  )
ON CONFLICT (slug) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Internal GNV Staff Profiles, Supervision & Team Hierarchy
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.platform_staff_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES public.platform_roles(id) ON DELETE RESTRICT,
  department TEXT NOT NULL DEFAULT 'Support',
  job_title TEXT NOT NULL DEFAULT '',
  supervisor_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  managing_super_admin_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  account_status TEXT NOT NULL DEFAULT 'active' CHECK (account_status IN ('invited', 'active', 'suspended', 'deactivated')),
  employment_status TEXT NOT NULL DEFAULT 'active' CHECK (employment_status IN ('active', 'on_leave', 'suspended', 'terminated')),
  invitation_status TEXT NOT NULL DEFAULT 'accepted' CHECK (invitation_status IN ('not_invited', 'pending', 'accepted', 'revoked', 'expired')),
  custom_permissions_json TEXT NOT NULL DEFAULT '{"grants":[],"revokes":[]}',
  assigned_business_ids_json TEXT NOT NULL DEFAULT '[]',
  assigned_branch_ids_json TEXT NOT NULL DEFAULT '[]',
  can_manage_cross_team INTEGER NOT NULL DEFAULT 0 CHECK (can_manage_cross_team IN (0, 1)),
  mfa_enforced INTEGER NOT NULL DEFAULT 1 CHECK (mfa_enforced IN (0, 1)),
  created_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  activated_at TIMESTAMPTZ,
  last_login_at TIMESTAMPTZ,
  suspended_at TIMESTAMPTZ,
  suspended_reason TEXT NOT NULL DEFAULT '',
  deactivated_at TIMESTAMPTZ,
  deactivated_reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_platform_staff_role ON public.platform_staff_profiles(role_id, account_status);
CREATE INDEX IF NOT EXISTS idx_platform_staff_super_admin ON public.platform_staff_profiles(managing_super_admin_id, account_status);
CREATE INDEX IF NOT EXISTS idx_platform_staff_supervisor ON public.platform_staff_profiles(supervisor_user_id);

-- Preserve & map existing production platform_admin accounts safely without changing users rows
INSERT INTO public.platform_staff_profiles (
  id, user_id, role_id, department, job_title,
  account_status, employment_status, invitation_status,
  mfa_enforced, activated_at, created_at, updated_at
)
SELECT
  'pstf_' || substr(md5(u.id), 1, 16),
  u.id,
  CASE
    WHEN u.platform_role = 'root_admin' THEN 'role_root_admin'
    WHEN u.platform_role = 'super_admin' THEN 'role_super_admin'
    WHEN u.platform_role = 'operations_admin' THEN 'role_operations_admin'
    WHEN u.platform_role = 'billing_admin' THEN 'role_billing_admin'
    WHEN u.platform_role = 'technical_support' THEN 'role_technical_support'
    ELSE 'role_support_admin'
  END,
  CASE
    WHEN u.platform_role = 'super_admin' THEN 'Executive Operations'
    WHEN u.platform_role = 'billing_admin' THEN 'Billing & Subscriptions'
    WHEN u.platform_role = 'operations_admin' THEN 'Onboarding & Verification'
    WHEN u.platform_role = 'technical_support' THEN 'Technical Engineering Support'
    ELSE 'Customer & Business Support'
  END,
  CASE
    WHEN u.platform_role = 'super_admin' THEN 'Platform Super Admin'
    WHEN u.platform_role = 'root_admin' THEN 'Root Admin'
    ELSE 'Support Admin'
  END,
  CASE WHEN u.is_active = 1 THEN 'active' ELSE 'deactivated' END,
  CASE WHEN u.is_active = 1 THEN 'active' ELSE 'terminated' END,
  'accepted',
  1,
  u.created_at,
  NOW(),
  NOW()
FROM public.users u
WHERE u.portal_type = 'platform_admin'
  AND NOT EXISTS (
    SELECT 1 FROM public.platform_staff_profiles p WHERE p.user_id = u.id
  );

-- ---------------------------------------------------------------------------
-- 3. Platform TOTP & Recovery MFA Credentials + Invitations + Team Transfer History
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.platform_mfa_credentials (
  user_id TEXT PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  totp_secret_encrypted TEXT NOT NULL DEFAULT '',
  totp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (totp_enabled IN (0, 1)),
  totp_enrolled_at TIMESTAMPTZ,
  totp_verified_at TIMESTAMPTZ,
  last_totp_step BIGINT,
  recovery_codes_hash_json TEXT NOT NULL DEFAULT '[]',
  recovery_codes_remaining INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.platform_staff_invitations (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  role_id TEXT NOT NULL REFERENCES public.platform_roles(id) ON DELETE RESTRICT,
  department TEXT NOT NULL DEFAULT 'Support',
  job_title TEXT NOT NULL DEFAULT '',
  supervisor_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  managing_super_admin_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  custom_permissions_json TEXT NOT NULL DEFAULT '{"grants":[],"revokes":[]}',
  assigned_business_ids_json TEXT NOT NULL DEFAULT '[]',
  assigned_branch_ids_json TEXT NOT NULL DEFAULT '[]',
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  invited_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  invited_by_name TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  accepted_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  revoked_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_staff_invites_active_email
  ON public.platform_staff_invitations(LOWER(email))
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_platform_staff_invites_status
  ON public.platform_staff_invitations(status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.platform_staff_team_transfers (
  id TEXT PRIMARY KEY,
  staff_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  from_super_admin_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  to_super_admin_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  from_supervisor_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  to_supervisor_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL DEFAULT '',
  transferred_by_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_platform_team_transfers_staff
  ON public.platform_staff_team_transfers(staff_user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. Session & OTP Hardening
-- ---------------------------------------------------------------------------
ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS absolute_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mfa_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS portal_scope TEXT NOT NULL DEFAULT 'standard';

CREATE INDEX IF NOT EXISTS idx_sessions_user_active_exp
  ON public.sessions(user_id, expires_at)
  WHERE revoked_at IS NULL;

-- Expand email_otp_codes.purpose safely to support MFA challenges and recovery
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
      AND t.relname = 'email_otp_codes'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%purpose%'
  LOOP
    EXECUTE format('ALTER TABLE public.email_otp_codes DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;

  ALTER TABLE public.email_otp_codes
    ADD CONSTRAINT chk_email_otp_codes_purpose
    CHECK (purpose IN ('verify_email', 'reset_password', 'login_mfa', 'sensitive_action_mfa', 'mfa_recovery'));
END $$;

-- ---------------------------------------------------------------------------
-- 5. Business Lifecycle Lock, Granular Restrictions, Support Extensions, Risk/Fraud & Deletion Governance
-- ---------------------------------------------------------------------------
ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS admin_status_locked INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS admin_status_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS admin_status_updated_by TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS admin_status_updated_at TIMESTAMPTZ;

DO $$
DECLARE
  con_name TEXT;
  invalid_cnt INTEGER;
BEGIN
  SELECT COUNT(*) INTO invalid_cnt
  FROM public.businesses
  WHERE status NOT IN ('active', 'restricted', 'suspended', 'deactivated', 'archived');

  IF invalid_cnt > 0 THEN
    RAISE EXCEPTION 'Cannot apply chk_businesses_status: % row(s) have unrecognized status.', invalid_cnt;
  END IF;

  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'businesses'
      AND c.contype = 'c'
      AND (c.conname = 'chk_businesses_status' OR pg_get_constraintdef(c.oid) ~ '\mstatus\M')
  LOOP
    EXECUTE format('ALTER TABLE public.businesses DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;

  ALTER TABLE public.businesses
    ADD CONSTRAINT chk_businesses_status
    CHECK (status IN ('active', 'restricted', 'suspended', 'deactivated', 'archived'));
END $$;

CREATE TABLE IF NOT EXISTS public.business_restrictions (
  business_id TEXT PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  disable_public_listing INTEGER NOT NULL DEFAULT 0 CHECK (disable_public_listing IN (0, 1)),
  disable_storefront INTEGER NOT NULL DEFAULT 0 CHECK (disable_storefront IN (0, 1)),
  disable_qr_ordering INTEGER NOT NULL DEFAULT 0 CHECK (disable_qr_ordering IN (0, 1)),
  disable_customer_bookings INTEGER NOT NULL DEFAULT 0 CHECK (disable_customer_bookings IN (0, 1)),
  disable_new_transactions INTEGER NOT NULL DEFAULT 0 CHECK (disable_new_transactions IN (0, 1)),
  disable_staff_login INTEGER NOT NULL DEFAULT 0 CHECK (disable_staff_login IN (0, 1)),
  full_lockdown INTEGER NOT NULL DEFAULT 0 CHECK (full_lockdown IN (0, 1)),
  restricted_modules_json TEXT NOT NULL DEFAULT '[]',
  restricted_branch_ids_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL DEFAULT '',
  updated_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Extend support_tickets non-destructively for tiered escalation & branch scoping
ALTER TABLE public.support_tickets
  ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES public.branches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS current_tier TEXT NOT NULL DEFAULT 'support_admin',
  ADD COLUMN IF NOT EXISTS team_super_admin_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS sla_due_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resolved_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL;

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
      AND (pg_get_constraintdef(c.oid) ~ '\mstatus\M' OR pg_get_constraintdef(c.oid) ~ '\mcurrent_tier\M')
  LOOP
    EXECUTE format('ALTER TABLE public.support_tickets DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;

  ALTER TABLE public.support_tickets
    ADD CONSTRAINT chk_support_tickets_status
    CHECK (status IN ('open', 'assigned', 'in_progress', 'waiting_user', 'waiting_business', 'waiting_internal_review', 'escalated', 'resolved', 'closed'));

  ALTER TABLE public.support_tickets
    ADD CONSTRAINT chk_support_tickets_tier
    CHECK (current_tier IN ('business', 'support_admin', 'super_admin', 'root_admin'));
END $$;

CREATE INDEX IF NOT EXISTS idx_support_tickets_tier_assigned
  ON public.support_tickets(current_tier, assigned_to_user_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.support_ticket_escalations (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES public.support_tickets(id) ON DELETE CASCADE,
  business_id TEXT REFERENCES public.businesses(id) ON DELETE CASCADE,
  from_tier TEXT NOT NULL CHECK (from_tier IN ('business', 'support_admin', 'super_admin', 'root_admin')),
  to_tier TEXT NOT NULL CHECK (to_tier IN ('business', 'support_admin', 'super_admin', 'root_admin')),
  escalated_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  target_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  investigation_notes TEXT NOT NULL DEFAULT '',
  actions_taken TEXT NOT NULL DEFAULT '',
  recommended_action TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  decision_status TEXT NOT NULL DEFAULT 'pending' CHECK (decision_status IN ('pending', 'returned', 'approved', 'rejected', 'overridden')),
  decision_notes TEXT NOT NULL DEFAULT '',
  decided_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ticket_escalations_ticket
  ON public.support_ticket_escalations(ticket_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.support_ticket_internal_notes (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES public.support_tickets(id) ON DELETE CASCADE,
  author_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT '',
  author_role TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ticket_internal_notes_ticket
  ON public.support_ticket_internal_notes(ticket_id, created_at ASC);

CREATE TABLE IF NOT EXISTS public.support_ticket_attachments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES public.support_tickets(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES public.support_ticket_messages(id) ON DELETE SET NULL,
  uploaded_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  file_size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_path TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'ticket_parties' CHECK (visibility IN ('ticket_parties', 'internal_only')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ticket_attachments_ticket
  ON public.support_ticket_attachments(ticket_id, created_at ASC);

CREATE TABLE IF NOT EXISTS public.business_risk_assessments (
  business_id TEXT PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  risk_level TEXT NOT NULL DEFAULT 'normal' CHECK (risk_level IN ('normal', 'under_review', 'elevated_risk', 'high_risk', 'critical')),
  summary TEXT NOT NULL DEFAULT '',
  next_review_date TEXT,
  last_assessed_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  last_assessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.business_compliance_cases (
  id TEXT PRIMARY KEY,
  case_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  ticket_id TEXT REFERENCES public.support_tickets(id) ON DELETE SET NULL,
  flag_category TEXT NOT NULL,
  risk_level TEXT NOT NULL DEFAULT 'under_review' CHECK (risk_level IN ('normal', 'under_review', 'elevated_risk', 'high_risk', 'critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'escalated_to_root', 'cleared', 'restricted', 'closed')),
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  findings TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',
  review_due_date TEXT,
  opened_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  assigned_to_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  decided_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_compliance_cases_biz
  ON public.business_compliance_cases(business_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.support_access_grants (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  ticket_id TEXT NOT NULL REFERENCES public.support_tickets(id) ON DELETE RESTRICT,
  staff_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  approved_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  access_scope TEXT NOT NULL DEFAULT 'read_diagnostics' CHECK (access_scope IN ('read_diagnostics', 'config_support')),
  allow_sensitive_docs INTEGER NOT NULL DEFAULT 0 CHECK (allow_sensitive_docs IN (0, 1)),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked')),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoked_by_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  owner_notified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_support_access_active
  ON public.support_access_grants(staff_user_id, business_id, status, expires_at);

CREATE TABLE IF NOT EXISTS public.business_deletion_requests (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE RESTRICT,
  requested_by_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  dependency_summary_json TEXT NOT NULL DEFAULT '{}',
  has_blocking_records INTEGER NOT NULL DEFAULT 1 CHECK (has_blocking_records IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending_root_approval' CHECK (status IN ('pending_root_approval', 'approved', 'rejected', 'blocked_by_retention', 'completed')),
  reviewed_by_root_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  decision_reason TEXT NOT NULL DEFAULT '',
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_business_deletion_requests_biz
  ON public.business_deletion_requests(business_id, status, created_at DESC);

-- ---------------------------------------------------------------------------
-- 6. PostgreSQL RLS, Platform Context & Least-Privilege Hardening
-- ---------------------------------------------------------------------------
-- Update audit_logs RLS policy to support both strict tenant transactions
-- and explicit withPlatformAdminTransaction context (keeping immutable triggers & revokes intact).
DROP POLICY IF EXISTS tenant_isolation_audit_logs ON public.audit_logs;
CREATE POLICY tenant_isolation_audit_logs ON public.audit_logs
  FOR ALL TO hospitality_rls_enforced
  USING (
    business_id = NULLIF(current_setting('app.current_business_id', true), '')
    OR current_setting('app.is_platform_admin', true) = 'true'
  )
  WITH CHECK (
    business_id = NULLIF(current_setting('app.current_business_id', true), '')
    OR current_setting('app.is_platform_admin', true) = 'true'
  );

-- Platform-only governance tables (strict app.is_platform_admin = 'true')
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'platform_roles',
    'platform_staff_profiles',
    'platform_mfa_credentials',
    'platform_staff_invitations',
    'platform_staff_team_transfers',
    'business_risk_assessments',
    'business_compliance_cases',
    'business_deletion_requests',
    'support_ticket_internal_notes'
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

    IF tbl = 'platform_staff_team_transfers' THEN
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

-- Shared tenant + platform-admin tables (strictly gated by either current_business_id OR platform_admin context)
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'business_restrictions',
    'support_access_grants',
    'support_ticket_escalations',
    'support_ticket_attachments'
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

    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO hospitality_rls_enforced', tbl);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_or_platform_%I ON public.%I', tbl, tbl);

    IF tbl = 'support_ticket_attachments' THEN
      EXECUTE format(
        'CREATE POLICY tenant_or_platform_%I ON public.%I FOR ALL TO hospitality_rls_enforced USING (current_setting(''app.is_platform_admin'', true) = ''true'' OR EXISTS (SELECT 1 FROM public.support_tickets st WHERE st.id = ticket_id AND st.business_id = NULLIF(current_setting(''app.current_business_id'', true), ''''))) WITH CHECK (current_setting(''app.is_platform_admin'', true) = ''true'' OR EXISTS (SELECT 1 FROM public.support_tickets st WHERE st.id = ticket_id AND st.business_id = NULLIF(current_setting(''app.current_business_id'', true), '''')))',
        tbl,
        tbl
      );
    ELSE
      EXECUTE format(
        'CREATE POLICY tenant_or_platform_%I ON public.%I FOR ALL TO hospitality_rls_enforced USING (current_setting(''app.is_platform_admin'', true) = ''true'' OR business_id = NULLIF(current_setting(''app.current_business_id'', true), '''')) WITH CHECK (current_setting(''app.is_platform_admin'', true) = ''true'' OR business_id = NULLIF(current_setting(''app.current_business_id'', true), ''''))',
        tbl,
        tbl
      );
    END IF;
  END LOOP;
END $$;

-- Update notifications RLS policy so platform admins can operate under strict
-- app.is_platform_admin = 'true' context and tenant workflows can emit
-- platform-admin notices (business_id IS NULL -> active platform_admin user)
-- without exposing cross-tenant notifications.
DROP POLICY IF EXISTS tenant_isolation_notifications ON public.notifications;
CREATE POLICY tenant_isolation_notifications ON public.notifications
  FOR ALL TO hospitality_rls_enforced
  USING (
    NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
    OR current_setting('app.is_platform_admin', true) = 'true'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_business_id', true), '') IS NULL
    OR business_id = NULLIF(current_setting('app.current_business_id', true), '')
    OR current_setting('app.is_platform_admin', true) = 'true'
    OR (
      business_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = recipient_user_id
          AND u.portal_type = 'platform_admin'
          AND u.is_active = 1
      )
    )
  );

COMMIT;
