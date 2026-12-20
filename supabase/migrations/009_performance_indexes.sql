-- ============================================================================
-- Migration 009: Enterprise High-Concurrency Performance Indexes & Schema Parity
-- Ensures gateway columns exist on PostgreSQL and eliminates sequential scans
-- across hot transactional, reporting, and auth paths.
-- Safe & idempotent (ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS).
-- ============================================================================

ALTER TABLE orders ADD COLUMN IF NOT EXISTS gateway_provider TEXT DEFAULT '';
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS payment_choice TEXT DEFAULT 'pay_at_business';
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS gateway_ref TEXT DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_order_items_dept_order ON order_items(department_order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_product ON order_items(product_id);

CREATE INDEX IF NOT EXISTS idx_dept_orders_order ON department_orders(order_id);
CREATE INDEX IF NOT EXISTS idx_dept_orders_biz_dept_created ON department_orders(business_id, department_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_customer_created ON orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_gateway_ref ON orders(gateway_ref);
CREATE INDEX IF NOT EXISTS idx_orders_biz_status_created ON orders(business_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_reservations_customer_created ON reservations(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reservations_room_active_dates ON reservations(room_id, status, check_in_date, check_out_date);
CREATE INDEX IF NOT EXISTS idx_reservations_gateway_ref ON reservations(gateway_ref);

CREATE INDEX IF NOT EXISTS idx_payments_biz_dept_created ON payments(business_id, department_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_biz_created ON payments(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_recorded_by ON payments(recorded_by_user_id, business_id, status);

CREATE INDEX IF NOT EXISTS idx_tables_biz_branch ON tables(business_id, branch_id, table_number);
CREATE INDEX IF NOT EXISTS idx_tables_qr_token ON tables(qr_token);
CREATE INDEX IF NOT EXISTS idx_rooms_qr_token ON rooms(qr_token);

CREATE INDEX IF NOT EXISTS idx_closing_reports_biz_closed ON daily_closing_reports(business_id, closed_at DESC);
CREATE INDEX IF NOT EXISTS idx_products_marketplace ON products(is_active, is_available, product_type, selling_price);
CREATE INDEX IF NOT EXISTS idx_businesses_status_created ON businesses(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_folio_charges_source ON folio_charges(folio_id, source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token_active ON sessions(token_hash, expires_at);
