-- Migration 010: Supabase Storage RLS Policies & Core Integrity / Idempotency Constraints

-- 1. Storage bucket RLS policies on storage.objects
-- Protect guest-ids-private and private-docs with an explicit RESTRICTIVE policy for client roles,
-- while permitting public READ ONLY for business-assets-public.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'objects'
  ) THEN
    DROP POLICY IF EXISTS hospitality_public_assets_read ON storage.objects;
    CREATE POLICY hospitality_public_assets_read
      ON storage.objects
      FOR SELECT
      TO anon, authenticated
      USING (bucket_id = 'business-assets-public');

    DROP POLICY IF EXISTS hospitality_deny_private_buckets ON storage.objects;
    CREATE POLICY hospitality_deny_private_buckets
      ON storage.objects
      AS RESTRICTIVE
      FOR ALL
      TO anon, authenticated
      USING (bucket_id NOT IN ('guest-ids-private', 'private-docs'))
      WITH CHECK (bucket_id NOT IN ('guest-ids-private', 'private-docs'));
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'Skipping storage.objects policy DDL due to role privileges; verify via Supabase Storage Dashboard if needed.';
END $$;

-- 2. Database-level non-negative inventory safety check (prevents silent negative oversells)
ALTER TABLE products DROP CONSTRAINT IF EXISTS chk_products_non_negative_qty;
ALTER TABLE products ADD CONSTRAINT chk_products_non_negative_qty CHECK (current_qty >= 0);

-- 3. Idempotent client_tx_id partial unique indexes to block duplicate offline/retry commits
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_biz_client_tx_unique
  ON orders(business_id, client_tx_id)
  WHERE client_tx_id IS NOT NULL AND client_tx_id <> '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_biz_client_tx_unique
  ON payments(business_id, client_tx_id)
  WHERE client_tx_id IS NOT NULL AND client_tx_id <> '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_movements_biz_client_tx_unique
  ON stock_movements(business_id, client_tx_id)
  WHERE client_tx_id IS NOT NULL AND client_tx_id <> '';
