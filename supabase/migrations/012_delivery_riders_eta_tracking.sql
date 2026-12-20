-- Migration 012: Order Acceptance & ETA Workflow, Delivery Zones, Hybrid Rider Management, Live GPS & Cash Reconciliation

-- 1. Extend existing product/category/department/business settings safely
ALTER TABLE products ADD COLUMN IF NOT EXISTS prep_time_minutes INTEGER NOT NULL DEFAULT 15;
ALTER TABLE product_categories ADD COLUMN IF NOT EXISTS default_prep_minutes INTEGER NOT NULL DEFAULT 20;
ALTER TABLE departments ADD COLUMN IF NOT EXISTS default_prep_minutes INTEGER NOT NULL DEFAULT 20;
ALTER TABLE departments ADD COLUMN IF NOT EXISTS response_sla_minutes INTEGER NOT NULL DEFAULT 5;
ALTER TABLE departments ADD COLUMN IF NOT EXISTS notification_sound_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE departments ADD COLUMN IF NOT EXISTS notification_prefs_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS delivery_assignment_mode TEXT NOT NULL DEFAULT 'hybrid';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS allow_grouped_deliveries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS delivery_fee_bearer TEXT NOT NULL DEFAULT 'customer';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS free_delivery_threshold DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS min_delivery_order_amount DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS max_delivery_distance_km DOUBLE PRECISION NOT NULL DEFAULT 25;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS allow_cash_on_delivery INTEGER NOT NULL DEFAULT 1;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS allow_rider_decline INTEGER NOT NULL DEFAULT 1;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS customer_notification_template_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS estimated_prep_minutes INTEGER;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS estimated_ready_at TIMESTAMPTZ;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS accepted_by_user_id TEXT;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS accepted_by_name TEXT DEFAULT '';
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS rejected_by_user_id TEXT;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS rejected_by_name TEXT DEFAULT '';
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS rejection_reason TEXT DEFAULT '';
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS prep_started_at TIMESTAMPTZ;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS prep_completed_at TIMESTAMPTZ;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS response_deadline_at TIMESTAMPTZ;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS escalation_reason TEXT DEFAULT '';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_prep_minutes INTEGER;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_ready_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_delivery_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_zone_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS rejection_reason TEXT DEFAULT '';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_lat DOUBLE PRECISION;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_lng DOUBLE PRECISION;

-- Widen orders & department_orders status/type CHECK constraints safely
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_order_type_check;
ALTER TABLE orders ADD CONSTRAINT orders_order_type_check
  CHECK (order_type IN ('dine_in', 'takeaway', 'pickup', 'delivery', 'room_service', 'service', 'event_group'));

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check
  CHECK (status IN ('received', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'served', 'completed', 'cancelled', 'rejected'));

ALTER TABLE department_orders DROP CONSTRAINT IF EXISTS department_orders_status_check;
ALTER TABLE department_orders ADD CONSTRAINT department_orders_status_check
  CHECK (status IN ('received', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'served', 'completed', 'cancelled', 'rejected'));

-- 2. Staff notification preferences (per user/department)
CREATE TABLE IF NOT EXISTS staff_notification_preferences (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  in_app_enabled INTEGER NOT NULL DEFAULT 1,
  sound_enabled INTEGER NOT NULL DEFAULT 1,
  push_enabled INTEGER NOT NULL DEFAULT 0,
  push_subscription_json TEXT NOT NULL DEFAULT '{}',
  email_enabled INTEGER NOT NULL DEFAULT 1,
  muted_categories_json TEXT NOT NULL DEFAULT '[]',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_staff_notif_prefs_biz ON staff_notification_preferences(business_id);

-- 3. ETA change & preparation estimate history
CREATE TABLE IF NOT EXISTS order_eta_history (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  department_order_id TEXT REFERENCES department_orders(id) ON DELETE CASCADE,
  delivery_id TEXT,
  previous_minutes INTEGER,
  new_minutes INTEGER NOT NULL,
  estimated_ready_at TIMESTAMPTZ,
  estimated_arrival_at TIMESTAMPTZ,
  reason TEXT NOT NULL DEFAULT '',
  changed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  changed_by_name TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_order_eta_history_order ON order_eta_history(order_id, created_at DESC);

-- 4. Delivery zones & configurable branch pricing
CREATE TABLE IF NOT EXISTS delivery_zones (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  delivery_fee DOUBLE PRECISION NOT NULL DEFAULT 0,
  per_km_fee DOUBLE PRECISION NOT NULL DEFAULT 0,
  min_order_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  free_delivery_threshold DOUBLE PRECISION NOT NULL DEFAULT 0,
  busy_surcharge DOUBLE PRECISION NOT NULL DEFAULT 0,
  max_distance_km DOUBLE PRECISION NOT NULL DEFAULT 25,
  estimated_delivery_minutes INTEGER NOT NULL DEFAULT 40,
  active_days_json TEXT NOT NULL DEFAULT '[0,1,2,3,4,5,6]',
  active_start_time TEXT NOT NULL DEFAULT '00:00',
  active_end_time TEXT NOT NULL DEFAULT '23:59',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_delivery_zones_biz ON delivery_zones(business_id, branch_id, is_active);

-- 5. External shared delivery providers (Super Admin managed)
CREATE TABLE IF NOT EXISTS external_delivery_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  service_areas_json TEXT NOT NULL DEFAULT '[]',
  base_fee DOUBLE PRECISION NOT NULL DEFAULT 1000,
  per_km_fee DOUBLE PRECISION NOT NULL DEFAULT 150,
  platform_commission_pct DOUBLE PRECISION NOT NULL DEFAULT 10,
  is_active INTEGER NOT NULL DEFAULT 1,
  approval_status TEXT NOT NULL DEFAULT 'approved' CHECK(approval_status IN ('pending', 'approved', 'suspended')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Hybrid riders (business_owned AND optional external_pool)
CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  rider_ref TEXT NOT NULL UNIQUE,
  rider_type TEXT NOT NULL DEFAULT 'business_owned' CHECK(rider_type IN ('business_owned', 'external_pool')),
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
  user_id TEXT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  external_provider_id TEXT REFERENCES external_delivery_providers(id) ON DELETE SET NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  photo_url TEXT NOT NULL DEFAULT '',
  id_reference TEXT NOT NULL DEFAULT '',
  vehicle_type TEXT NOT NULL DEFAULT 'motorcycle' CHECK(vehicle_type IN ('motorcycle', 'bicycle', 'car', 'van', 'other')),
  vehicle_plate TEXT NOT NULL DEFAULT '',
  delivery_zones_json TEXT NOT NULL DEFAULT '[]',
  service_cities_json TEXT NOT NULL DEFAULT '[]',
  emergency_contact TEXT NOT NULL DEFAULT '',
  account_status TEXT NOT NULL DEFAULT 'active' CHECK(account_status IN ('pending', 'active', 'suspended')),
  availability_status TEXT NOT NULL DEFAULT 'offline' CHECK(availability_status IN ('offline', 'available', 'busy')),
  max_active_deliveries INTEGER NOT NULL DEFAULT 1,
  is_approved INTEGER NOT NULL DEFAULT 1,
  last_latitude DOUBLE PRECISION,
  last_longitude DOUBLE PRECISION,
  last_location_at TIMESTAMPTZ,
  rating_avg DOUBLE PRECISION NOT NULL DEFAULT 5.0,
  completed_deliveries INTEGER NOT NULL DEFAULT 0,
  failed_deliveries INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_riders_biz ON riders(business_id, branch_id, availability_status, account_status);
CREATE INDEX IF NOT EXISTS idx_riders_pool ON riders(rider_type, availability_status, account_status, is_approved);

-- 7. Deliveries lifecycle & cash reconciliation
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  delivery_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  rider_id TEXT REFERENCES riders(id) ON DELETE SET NULL,
  external_provider_id TEXT REFERENCES external_delivery_providers(id) ON DELETE SET NULL,
  assignment_mode TEXT NOT NULL DEFAULT 'manual' CHECK(assignment_mode IN ('manual', 'auto_inhouse', 'external_pool', 'hybrid')),
  zone_id TEXT REFERENCES delivery_zones(id) ON DELETE SET NULL,
  pickup_address TEXT NOT NULL DEFAULT '',
  pickup_lat DOUBLE PRECISION,
  pickup_lng DOUBLE PRECISION,
  delivery_address TEXT NOT NULL DEFAULT '',
  delivery_lat DOUBLE PRECISION,
  delivery_lng DOUBLE PRECISION,
  delivery_instructions TEXT NOT NULL DEFAULT '',
  delivery_fee DOUBLE PRECISION NOT NULL DEFAULT 0,
  delivery_fee_bearer TEXT NOT NULL DEFAULT 'customer',
  rider_payout_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'awaiting_prep' CHECK(status IN (
    'awaiting_prep', 'awaiting_rider', 'rider_assigned', 'accepted_by_rider',
    'arrived_at_pickup', 'picked_up', 'on_the_way', 'arrived_at_destination',
    'delivered', 'completed', 'cancelled', 'failed'
  )),
  estimated_pickup_at TIMESTAMPTZ,
  estimated_arrival_at TIMESTAMPTZ,
  tracking_enabled INTEGER NOT NULL DEFAULT 0,
  last_latitude DOUBLE PRECISION,
  last_longitude DOUBLE PRECISION,
  last_location_at TIMESTAMPTZ,
  cash_expected DOUBLE PRECISION NOT NULL DEFAULT 0,
  cash_collected DOUBLE PRECISION NOT NULL DEFAULT 0,
  cash_remitted DOUBLE PRECISION NOT NULL DEFAULT 0,
  cash_reconciliation_status TEXT NOT NULL DEFAULT 'not_applicable' CHECK(cash_reconciliation_status IN ('not_applicable', 'pending', 'collected', 'partial', 'reconciled')),
  assigned_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  arrived_pickup_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  on_the_way_at TIMESTAMPTZ,
  arrived_dest_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  cancellation_reason TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_deliveries_biz_status ON deliveries(business_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deliveries_rider_status ON deliveries(rider_id, status);
CREATE INDEX IF NOT EXISTS idx_deliveries_customer ON deliveries(customer_id, created_at DESC);

-- 8. Rider assignment offer/accept/decline audit trail
CREATE TABLE IF NOT EXISTS rider_assignments (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  assignment_type TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'accepted', 'declined', 'reassigned', 'completed', 'cancelled')),
  decline_reason TEXT NOT NULL DEFAULT '',
  assigned_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  responded_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_rider_assignments_del ON rider_assignments(delivery_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rider_assignments_rider ON rider_assignments(rider_id, status);

-- 9. Active GPS location trail (stopped automatically upon delivery completion/cancellation)
CREATE TABLE IF NOT EXISTS delivery_location_updates (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  accuracy_m DOUBLE PRECISION DEFAULT 0,
  heading DOUBLE PRECISION DEFAULT 0,
  speed_mps DOUBLE PRECISION DEFAULT 0,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_delivery_locs_del ON delivery_location_updates(delivery_id, recorded_at DESC);

-- 10. Delivery exception & problem reports
CREATE TABLE IF NOT EXISTS delivery_issues (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  reported_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reported_by_role TEXT NOT NULL DEFAULT 'rider',
  issue_type TEXT NOT NULL CHECK(issue_type IN (
    'customer_unavailable', 'incorrect_address', 'customer_unreachable',
    'vehicle_breakdown', 'accident_emergency', 'package_damaged',
    'order_missing', 'payment_problem', 'delivery_delayed', 'other'
  )),
  severity TEXT NOT NULL DEFAULT 'medium' CHECK(severity IN ('low', 'medium', 'high', 'critical')),
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'under_review', 'resolved', 'escalated')),
  resolution_notes TEXT NOT NULL DEFAULT '',
  resolved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_delivery_issues_biz ON delivery_issues(business_id, status, created_at DESC);

-- 11. Rider cash collection, remittance & payout ledger
CREATE TABLE IF NOT EXISTS rider_cash_ledger (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  entry_type TEXT NOT NULL CHECK(entry_type IN ('cash_collected', 'cash_remitted', 'rider_payout', 'delivery_fee')),
  amount DOUBLE PRECISION NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'cash',
  notes TEXT NOT NULL DEFAULT '',
  recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  recorded_by_name TEXT NOT NULL DEFAULT '',
  shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
  dedupe_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rider_cash_ledger_biz ON rider_cash_ledger(business_id, rider_id, created_at DESC);

-- 12. Customer order/delivery notification delivery logs & deduplication
CREATE TABLE IF NOT EXISTS customer_notification_logs (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  order_id TEXT REFERENCES orders(id) ON DELETE CASCADE,
  delivery_id TEXT REFERENCES deliveries(id) ON DELETE CASCADE,
  recipient_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  channel TEXT NOT NULL DEFAULT 'in_app' CHECK(channel IN ('in_app', 'email', 'whatsapp', 'push')),
  event_key TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'sent',
  dedupe_key TEXT UNIQUE,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cust_notif_logs_order ON customer_notification_logs(order_id, created_at DESC);

-- 13. Row-Level Security policies for all new tenant-scoped tables
DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'staff_notification_preferences',
    'order_eta_history',
    'delivery_zones',
    'deliveries',
    'rider_assignments',
    'delivery_location_updates',
    'delivery_issues',
    'rider_cash_ledger',
    'customer_notification_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON %I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I USING (
        current_setting(''app.current_business_id'', true) IS NULL
        OR current_setting(''app.current_business_id'', true) = ''''
        OR business_id = current_setting(''app.current_business_id'', true)
      ) WITH CHECK (
        current_setting(''app.current_business_id'', true) IS NULL
        OR current_setting(''app.current_business_id'', true) = ''''
        OR business_id = current_setting(''app.current_business_id'', true)
      )',
      tbl, tbl
    );
  END LOOP;

  ALTER TABLE riders ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS tenant_isolation_riders ON riders;
  CREATE POLICY tenant_isolation_riders ON riders USING (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR rider_type = 'external_pool'
    OR business_id = current_setting('app.current_business_id', true)
  ) WITH CHECK (
    current_setting('app.current_business_id', true) IS NULL
    OR current_setting('app.current_business_id', true) = ''
    OR business_id = current_setting('app.current_business_id', true)
  );
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hospitality_rls_enforced;
