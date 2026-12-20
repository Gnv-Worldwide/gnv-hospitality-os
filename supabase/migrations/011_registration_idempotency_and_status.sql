-- Migration 011: Staged Registration Status Tracking & Fast Idempotency Lookup

ALTER TABLE businesses
  ADD COLUMN IF NOT EXISTS registration_stage TEXT NOT NULL DEFAULT 'completed';

CREATE INDEX IF NOT EXISTS idx_sync_receipts_client_tx_entity
  ON sync_receipts(client_tx_id, entity_type);
