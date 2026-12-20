CREATE TABLE IF NOT EXISTS auth_rate_limit_buckets (
  key_hash TEXT NOT NULL,
  window_start_ms BIGINT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_hash, window_start_ms)
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_window
  ON auth_rate_limit_buckets(window_start_ms);

ALTER TABLE auth_rate_limit_buckets ENABLE ROW LEVEL SECURITY;

CREATE POLICY auth_rate_limit_service_access ON auth_rate_limit_buckets
  FOR ALL
  USING (current_user <> 'hospitality_rls_enforced')
  WITH CHECK (current_user <> 'hospitality_rls_enforced');
