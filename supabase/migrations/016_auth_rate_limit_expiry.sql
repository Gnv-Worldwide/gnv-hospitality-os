-- 016: Add explicit bucket expiry & temporary lockout columns to auth_rate_limit_buckets
-- Preserves all existing user, business, employee, password, and session records as well as RLS policies.

CREATE TABLE IF NOT EXISTS auth_rate_limit_buckets (
  key_hash TEXT NOT NULL,
  window_start_ms BIGINT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  expires_at_ms BIGINT NOT NULL DEFAULT 0,
  locked_until_ms BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (key_hash, window_start_ms)
);

ALTER TABLE auth_rate_limit_buckets
  ADD COLUMN IF NOT EXISTS expires_at_ms BIGINT NOT NULL DEFAULT 0;

ALTER TABLE auth_rate_limit_buckets
  ADD COLUMN IF NOT EXISTS locked_until_ms BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_window
  ON auth_rate_limit_buckets(window_start_ms);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_expires
  ON auth_rate_limit_buckets(expires_at_ms);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_lock
  ON auth_rate_limit_buckets(key_hash, locked_until_ms);

ALTER TABLE auth_rate_limit_buckets ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'auth_rate_limit_buckets'
      AND policyname = 'auth_rate_limit_service_access'
  ) THEN
    CREATE POLICY auth_rate_limit_service_access ON auth_rate_limit_buckets
      FOR ALL
      USING (current_user <> 'hospitality_rls_enforced')
      WITH CHECK (current_user <> 'hospitality_rls_enforced');
  END IF;
END $$;
