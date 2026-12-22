-- 017: Seven-Day Free Trial Architecture, Anti-Abuse Trial Claims & Conversion Tracking
-- Safe & idempotent: NEVER converts existing paid subscriptions into trial subscriptions.

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS trial_eligible INTEGER NOT NULL DEFAULT 1;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS trial_started_at TIMESTAMPTZ;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS trial_consumed_at TIMESTAMPTZ;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS trial_converted_at TIMESTAMPTZ;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS trial_review_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS trial_review_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS owner_email_canonical TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS owner_phone_normalized TEXT NOT NULL DEFAULT '';

ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS trial_duration_days INTEGER NOT NULL DEFAULT 7;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS trial_started_at TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS trial_converted_at TIMESTAMPTZ;

-- Preserve existing trial history cleanly WITHOUT touching paid non-trial subscriptions (is_trial = 0)
UPDATE businesses b
SET trial_started_at = COALESCE(b.trial_started_at, s.starts_at, s.created_at),
    trial_ends_at = COALESCE(b.trial_ends_at, s.expires_at),
    trial_consumed_at = COALESCE(b.trial_consumed_at, s.starts_at, s.created_at)
FROM subscriptions s
WHERE s.business_id = b.id
  AND s.is_trial = 1
  AND b.trial_consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS trial_claims (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE,
  owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  owner_email_canonical TEXT NOT NULL DEFAULT '',
  owner_phone_normalized TEXT NOT NULL DEFAULT '',
  business_fingerprint TEXT NOT NULL DEFAULT '',
  review_status TEXT NOT NULL DEFAULT 'clear' CHECK(review_status IN ('clear', 'flagged_duplicate', 'approved', 'rejected')),
  review_notes TEXT NOT NULL DEFAULT '',
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_trial_claims_email ON trial_claims(owner_email_canonical);
CREATE INDEX IF NOT EXISTS idx_trial_claims_phone ON trial_claims(owner_phone_normalized);
CREATE INDEX IF NOT EXISTS idx_trial_claims_fp ON trial_claims(business_fingerprint);
CREATE INDEX IF NOT EXISTS idx_businesses_trial_review ON businesses(trial_review_status, trial_ends_at);

ALTER TABLE trial_claims ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    DROP POLICY IF EXISTS trial_claims_platform_access ON trial_claims;
    CREATE POLICY trial_claims_platform_access ON trial_claims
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

    GRANT SELECT, INSERT, UPDATE, DELETE ON trial_claims TO hospitality_rls_enforced;
  END IF;
END $$;
