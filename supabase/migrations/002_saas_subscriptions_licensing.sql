-- GNV HOSPITALITY MANAGEMENT — Incremental SaaS Subscription, Licensing & Super Admin Migration
-- Safe & idempotent: preserves all existing tenants, users, orders, bookings, inventory, and payment settings.

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_portal_type_check;
ALTER TABLE users ADD CONSTRAINT users_portal_type_check CHECK(portal_type IN ('customer', 'staff', 'ceo', 'platform_admin'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS platform_role TEXT NOT NULL DEFAULT '';

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS suspension_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_logs ALTER COLUMN business_id DROP NOT NULL;

CREATE TABLE IF NOT EXISTS subscription_plans (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  annual_price DOUBLE PRECISION NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  duration_days INTEGER NOT NULL DEFAULT 365,
  max_staff INTEGER NOT NULL DEFAULT 3,
  max_branches INTEGER NOT NULL DEFAULT 1,
  features_json TEXT NOT NULL DEFAULT '[]',
  promo_discount_pct DOUBLE PRECISION NOT NULL DEFAULT 0,
  promo_label TEXT NOT NULL DEFAULT '',
  is_custom INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_archived INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS promotional_offers (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  discount_type TEXT NOT NULL CHECK(discount_type IN ('percentage', 'fixed')),
  discount_value DOUBLE PRECISION NOT NULL DEFAULT 0,
  applicable_plan_code TEXT NOT NULL DEFAULT '',
  max_redemptions INTEGER NOT NULL DEFAULT 0,
  redemptions_count INTEGER NOT NULL DEFAULT 0,
  valid_from TIMESTAMPTZ,
  valid_until TIMESTAMPTZ,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES subscription_plans(id),
  plan_code TEXT NOT NULL,
  plan_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending_payment', 'active', 'expiring_soon', 'grace_period', 'expired', 'suspended', 'cancelled')),
  is_trial INTEGER NOT NULL DEFAULT 0,
  annual_price DOUBLE PRECISION NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  max_staff INTEGER NOT NULL DEFAULT 3,
  max_branches INTEGER NOT NULL DEFAULT 1,
  features_json TEXT NOT NULL DEFAULT '[]',
  starts_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  grace_period_days INTEGER NOT NULL DEFAULT 7,
  grace_ends_at TIMESTAMPTZ,
  auto_renew_consent INTEGER NOT NULL DEFAULT 0,
  suspended_at TIMESTAMPTZ,
  suspension_reason TEXT NOT NULL DEFAULT '',
  cancelled_at TIMESTAMPTZ,
  cancellation_reason TEXT NOT NULL DEFAULT '',
  last_reminder_stage TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_biz ON subscriptions(business_id, status, expires_at);

CREATE TABLE IF NOT EXISTS licences (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  licence_number TEXT NOT NULL UNIQUE,
  plan_name TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK(status IN ('pending', 'active', 'expiring_soon', 'grace_period', 'expired', 'suspended', 'cancelled')),
  authorized_staff INTEGER NOT NULL DEFAULT 3,
  authorized_branches INTEGER NOT NULL DEFAULT 1,
  features_json TEXT NOT NULL DEFAULT '[]',
  verification_hash TEXT NOT NULL DEFAULT '',
  issued_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_licences_biz ON licences(business_id, status);
CREATE INDEX IF NOT EXISTS idx_licences_num ON licences(licence_number);

CREATE TABLE IF NOT EXISTS subscription_invoices (
  id TEXT PRIMARY KEY,
  invoice_number TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  plan_id TEXT NOT NULL REFERENCES subscription_plans(id),
  plan_name TEXT NOT NULL,
  billing_action TEXT NOT NULL CHECK(billing_action IN ('initial', 'renewal', 'upgrade', 'custom')),
  subtotal_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  discount_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  promo_code TEXT NOT NULL DEFAULT '',
  total_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL CHECK(status IN ('unpaid', 'pending_verification', 'paid', 'failed', 'refunded', 'cancelled')),
  due_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ,
  receipt_number TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sub_invoices_biz ON subscription_invoices(business_id, status, created_at);

CREATE TABLE IF NOT EXISTS subscription_payments (
  id TEXT PRIMARY KEY,
  payment_ref TEXT NOT NULL UNIQUE,
  invoice_id TEXT NOT NULL REFERENCES subscription_invoices(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK(provider IN ('paystack', 'flutterwave', 'bank_transfer', 'manual_comp')),
  amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL CHECK(status IN ('initiated', 'pending_verification', 'paid', 'failed', 'refunded', 'rejected')),
  provider_ref TEXT NOT NULL DEFAULT '',
  payer_email TEXT NOT NULL DEFAULT '',
  transfer_sender_name TEXT NOT NULL DEFAULT '',
  transfer_bank_name TEXT NOT NULL DEFAULT '',
  transfer_proof_url TEXT NOT NULL DEFAULT '',
  verified_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  verified_by_name TEXT NOT NULL DEFAULT '',
  verified_at TIMESTAMPTZ,
  rejection_reason TEXT NOT NULL DEFAULT '',
  receipt_number TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sub_payments_biz ON subscription_payments(business_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_sub_payments_ref ON subscription_payments(payment_ref);

CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK(scope IN ('platform_subscription', 'business_customer')),
  provider TEXT NOT NULL,
  event_key TEXT NOT NULL UNIQUE,
  business_id TEXT REFERENCES businesses(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subscription_notifications (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  milestone TEXT NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('in_app', 'email', 'whatsapp')),
  recipient TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'sent',
  external_ref TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sub_notif_biz ON subscription_notifications(business_id, created_at);

CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL DEFAULT '{}',
  updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS business_onboarding_steps (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  step_key TEXT NOT NULL,
  title TEXT NOT NULL,
  is_completed INTEGER NOT NULL DEFAULT 0,
  completed_at TIMESTAMPTZ,
  UNIQUE(business_id, step_key)
);

-- Enable Row-Level Security on SaaS subscription & licensing tables
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE licences ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_onboarding_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_payment_methods ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_transfer_submissions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_subscriptions ON subscriptions;
CREATE POLICY tenant_isolation_subscriptions ON subscriptions
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR current_setting('app.current_business_id', true) IS NULL
    OR business_id = current_setting('app.current_business_id', true)
  );

DROP POLICY IF EXISTS tenant_isolation_licences ON licences;
CREATE POLICY tenant_isolation_licences ON licences
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR current_setting('app.current_business_id', true) IS NULL
    OR business_id = current_setting('app.current_business_id', true)
  );

DROP POLICY IF EXISTS tenant_isolation_sub_invoices ON subscription_invoices;
CREATE POLICY tenant_isolation_sub_invoices ON subscription_invoices
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR current_setting('app.current_business_id', true) IS NULL
    OR business_id = current_setting('app.current_business_id', true)
  );

DROP POLICY IF EXISTS tenant_isolation_sub_payments ON subscription_payments;
CREATE POLICY tenant_isolation_sub_payments ON subscription_payments
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR current_setting('app.current_business_id', true) IS NULL
    OR business_id = current_setting('app.current_business_id', true)
  );

DROP POLICY IF EXISTS tenant_isolation_sub_notifications ON subscription_notifications;
CREATE POLICY tenant_isolation_sub_notifications ON subscription_notifications
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR current_setting('app.current_business_id', true) IS NULL
    OR business_id = current_setting('app.current_business_id', true)
  );

DROP POLICY IF EXISTS tenant_isolation_onboarding_steps ON business_onboarding_steps;
CREATE POLICY tenant_isolation_onboarding_steps ON business_onboarding_steps
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR current_setting('app.current_business_id', true) IS NULL
    OR business_id = current_setting('app.current_business_id', true)
  );

DROP POLICY IF EXISTS tenant_isolation_payment_methods ON business_payment_methods;
CREATE POLICY tenant_isolation_payment_methods ON business_payment_methods
  USING (
    current_setting('app.current_business_id', true) IS NULL
    OR business_id = current_setting('app.current_business_id', true)
  );

DROP POLICY IF EXISTS tenant_isolation_bank_transfers ON bank_transfer_submissions;
CREATE POLICY tenant_isolation_bank_transfers ON bank_transfer_submissions
  USING (
    current_setting('app.current_business_id', true) IS NULL
    OR business_id = current_setting('app.current_business_id', true)
  );
