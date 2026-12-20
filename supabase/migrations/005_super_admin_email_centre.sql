-- ==============================================================================
-- HOSPITALITY OS — Migration 005
-- Super Admin Central Email Communication & Subscription Notification Centre
-- ==============================================================================

CREATE TABLE IF NOT EXISTS business_email_contacts (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  recipient_name TEXT NOT NULL DEFAULT '',
  is_primary INTEGER NOT NULL DEFAULT 1,
  email_verified INTEGER NOT NULL DEFAULT 0,
  allow_essential_notices INTEGER NOT NULL DEFAULT 1,
  allow_security_notices INTEGER NOT NULL DEFAULT 1,
  allow_product_updates INTEGER NOT NULL DEFAULT 1,
  allow_marketing INTEGER NOT NULL DEFAULT 1,
  suppressed INTEGER NOT NULL DEFAULT 0,
  suppression_reason TEXT NOT NULL DEFAULT '',
  unsubscribe_token TEXT NOT NULL UNIQUE,
  last_delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(business_id, email)
);
CREATE INDEX IF NOT EXISTS idx_biz_email_contacts_biz ON business_email_contacts(business_id, is_primary);
CREATE INDEX IF NOT EXISTS idx_biz_email_contacts_email ON business_email_contacts(email);

CREATE TABLE IF NOT EXISTS email_templates (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('platform_updates', 'maintenance', 'announcements', 'general', 'subscription')),
  subject_template TEXT NOT NULL,
  heading_template TEXT NOT NULL DEFAULT '',
  body_html_template TEXT NOT NULL,
  cta_label TEXT NOT NULL DEFAULT '',
  cta_url TEXT NOT NULL DEFAULT '',
  is_system INTEGER NOT NULL DEFAULT 1,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_campaigns (
  id TEXT PRIMARY KEY,
  campaign_ref TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('platform_updates', 'maintenance', 'announcements', 'general', 'subscription')),
  audience_type TEXT NOT NULL DEFAULT 'all' CHECK(audience_type IN ('all', 'active', 'expired', 'expiring_soon', 'plan', 'selected')),
  audience_filter_json TEXT NOT NULL DEFAULT '{}',
  subject TEXT NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  body_html TEXT NOT NULL,
  body_text TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '',
  cta_label TEXT NOT NULL DEFAULT '',
  cta_url TEXT NOT NULL DEFAULT '',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  maintenance_meta_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'scheduled', 'processing', 'sent', 'partially_delivered', 'failed', 'cancelled')),
  scheduled_for TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  total_recipients INTEGER NOT NULL DEFAULT 0,
  queued_count INTEGER NOT NULL DEFAULT 0,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  delivered_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  bounced_count INTEGER NOT NULL DEFAULT 0,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL DEFAULT 'GNV Super Admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_email_campaigns_status ON email_campaigns(status, scheduled_for);

CREATE TABLE IF NOT EXISTS email_delivery_logs (
  id TEXT PRIMARY KEY,
  campaign_id TEXT REFERENCES email_campaigns(id) ON DELETE SET NULL,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  contact_id TEXT REFERENCES business_email_contacts(id) ON DELETE SET NULL,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  reminder_interval_key TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT UNIQUE,
  category TEXT NOT NULL CHECK(category IN ('platform_updates', 'maintenance', 'announcements', 'general', 'subscription')),
  recipient_email TEXT NOT NULL,
  recipient_name TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL,
  body_html TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'accepted', 'delivered', 'bounced', 'failed', 'suppressed', 'cancelled')),
  provider TEXT NOT NULL DEFAULT '',
  provider_message_id TEXT NOT NULL DEFAULT '',
  failure_reason TEXT NOT NULL DEFAULT '',
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  next_retry_at TIMESTAMPTZ,
  sent_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  sent_by_name TEXT NOT NULL DEFAULT 'GNV System',
  accepted_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  bounced_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_email_logs_campaign ON email_delivery_logs(campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_email_logs_biz ON email_delivery_logs(business_id, created_at);
CREATE INDEX IF NOT EXISTS idx_email_logs_msgid ON email_delivery_logs(provider_message_id);
CREATE INDEX IF NOT EXISTS idx_email_logs_retry ON email_delivery_logs(status, next_retry_at);

CREATE TABLE IF NOT EXISTS email_webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  event_type TEXT NOT NULL,
  provider_message_id TEXT NOT NULL DEFAULT '',
  recipient_email TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_email_webhooks_msgid ON email_webhook_events(provider_message_id, event_type);

-- Enable Row-Level Security on tenant-scoped email tables
ALTER TABLE business_email_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_delivery_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_business_email_contacts ON business_email_contacts;
CREATE POLICY tenant_isolation_business_email_contacts ON business_email_contacts
  USING (current_setting('app.current_business_id', true) IS NULL OR business_id = current_setting('app.current_business_id', true));

DROP POLICY IF EXISTS tenant_isolation_email_delivery_logs ON email_delivery_logs;
CREATE POLICY tenant_isolation_email_delivery_logs ON email_delivery_logs
  USING (current_setting('app.current_business_id', true) IS NULL OR business_id = current_setting('app.current_business_id', true));
