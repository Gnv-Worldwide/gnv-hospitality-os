export const SQLITE_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  tax_rate REAL NOT NULL DEFAULT 7.5,
  service_charge_rate REAL NOT NULL DEFAULT 5.0,
  default_closing_time TEXT NOT NULL DEFAULT '00:00',
  timezone TEXT NOT NULL DEFAULT 'Africa/Lagos',
  supports_delivery INTEGER NOT NULL DEFAULT 1,
  delivery_fee REAL NOT NULL DEFAULT 1500,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'restricted', 'suspended', 'deactivated', 'archived')),
  suspension_reason TEXT NOT NULL DEFAULT '',
  admin_status_locked INTEGER NOT NULL DEFAULT 0,
  admin_status_reason TEXT NOT NULL DEFAULT '',
  admin_status_updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  admin_status_updated_at TEXT,
  inventory_deduction_stage TEXT NOT NULL DEFAULT 'received',
  menu_publish_time TEXT NOT NULL DEFAULT '06:00',
  allow_alcohol INTEGER NOT NULL DEFAULT 1,
  menu_mode TEXT NOT NULL DEFAULT 'shared',
  delivery_assignment_mode TEXT NOT NULL DEFAULT 'hybrid',
  allow_grouped_deliveries INTEGER NOT NULL DEFAULT 0,
  delivery_fee_bearer TEXT NOT NULL DEFAULT 'customer',
  free_delivery_threshold REAL NOT NULL DEFAULT 0,
  min_delivery_order_amount REAL NOT NULL DEFAULT 0,
  max_delivery_distance_km REAL NOT NULL DEFAULT 25,
  allow_cash_on_delivery INTEGER NOT NULL DEFAULT 1,
  allow_rider_decline INTEGER NOT NULL DEFAULT 1,
  customer_notification_template_json TEXT NOT NULL DEFAULT '{}',
  registration_stage TEXT NOT NULL DEFAULT 'completed',
  verification_status TEXT NOT NULL DEFAULT 'verified' CHECK(verification_status IN ('unverified','pending','submitted','under_review','additional_info_required','verified','rejected')),
  is_marketplace_published INTEGER NOT NULL DEFAULT 1,
  verification_submitted_at TEXT,
  verification_reviewed_at TEXT,
  verification_reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  verification_rejection_reason TEXT NOT NULL DEFAULT '',
  verification_notes TEXT NOT NULL DEFAULT '',
  verification_checklist_json TEXT NOT NULL DEFAULT '{}',
  trial_eligible INTEGER NOT NULL DEFAULT 1,
  trial_started_at TEXT,
  trial_ends_at TEXT,
  trial_consumed_at TEXT,
  trial_converted_at TEXT,
  trial_review_status TEXT NOT NULL DEFAULT 'none',
  trial_review_reason TEXT NOT NULL DEFAULT '',
  owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  owner_email_canonical TEXT NOT NULL DEFAULT '',
  owner_phone_normalized TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_businesses_owner_user ON businesses(owner_user_id) WHERE owner_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS business_profiles (
  business_id TEXT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  logo_url TEXT,
  cover_url TEXT,
  gallery_json TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  website TEXT DEFAULT '',
  operating_hours TEXT NOT NULL DEFAULT '24/7',
  services_json TEXT NOT NULL DEFAULT '[]',
  tax_id TEXT DEFAULT '',
  receipt_footer TEXT DEFAULT 'Thank you for choosing us. We look forward to welcoming you again!',
  receipt_prefix TEXT DEFAULT 'RCP',
  brand_primary_color TEXT NOT NULL DEFAULT '#0284c7',
  brand_accent_color TEXT NOT NULL DEFAULT '#10b981',
  custom_domain TEXT NOT NULL DEFAULT '',
  social_links_json TEXT NOT NULL DEFAULT '{}',
  show_powered_by_footer INTEGER NOT NULL DEFAULT 1,
  ordering_preferences_json TEXT NOT NULL DEFAULT '{}',
  guest_registration_config_json TEXT NOT NULL DEFAULT '{}',
  registered_name TEXT NOT NULL DEFAULT '',
  trading_name TEXT NOT NULL DEFAULT '',
  registration_number TEXT NOT NULL DEFAULT '',
  authorized_representatives_json TEXT NOT NULL DEFAULT '[]',
  rating_avg REAL NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS branches (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  code TEXT NOT NULL,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  country TEXT NOT NULL,
  latitude REAL,
  longitude REAL,
  phone TEXT DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  operating_hours TEXT NOT NULL DEFAULT '',
  manager_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  settings_json TEXT NOT NULL DEFAULT '{}',
  timezone TEXT NOT NULL DEFAULT 'Africa/Lagos',
  closing_time TEXT NOT NULL DEFAULT '00:00',
  is_primary INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'temporarily_closed', 'archived')),
  closed_reason TEXT NOT NULL DEFAULT '',
  closed_at TEXT,
  closed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reopened_at TEXT,
  reopened_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  archive_reason TEXT NOT NULL DEFAULT '',
  archived_at TEXT,
  archived_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, code)
);
CREATE INDEX IF NOT EXISTS idx_branches_business ON branches(business_id);
CREATE INDEX IF NOT EXISTS idx_branches_location ON branches(city, state, country);
CREATE INDEX IF NOT EXISTS idx_branches_biz_active_count ON branches(business_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_branches_biz_occupied_slots ON branches(business_id) WHERE status IN ('active', 'temporarily_closed');
CREATE INDEX IF NOT EXISTS idx_branches_manager_user ON branches(manager_user_id) WHERE manager_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  phone TEXT DEFAULT '',
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  portal_type TEXT NOT NULL CHECK(portal_type IN ('customer', 'staff', 'ceo', 'platform_admin')),
  platform_role TEXT NOT NULL DEFAULT '',
  email_verified INTEGER NOT NULL DEFAULT 1,
  email_verified_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK(must_change_password IN (0, 1)),
  password_changed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
  device_info TEXT DEFAULT '',
  ip_address TEXT DEFAULT '',
  expires_at TEXT NOT NULL,
  last_active_at TEXT,
  absolute_expires_at TEXT,
  mfa_verified_at TEXT,
  portal_scope TEXT NOT NULL DEFAULT 'standard',
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_active_root_admin
  ON users(platform_role)
  WHERE portal_type = 'platform_admin' AND platform_role = 'root_admin' AND is_active = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_root_admin_lock
  ON users(platform_role)
  WHERE portal_type = 'platform_admin' AND platform_role = 'root_admin';

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS email_otp_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('verify_email', 'reset_password', 'login_mfa', 'sensitive_action_mfa', 'mfa_recovery')),
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  last_sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS auth_rate_limit_buckets (
  key_hash TEXT NOT NULL,
  window_start_ms INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  expires_at_ms INTEGER NOT NULL DEFAULT 0,
  locked_until_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_hash, window_start_ms)
);
CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_window ON auth_rate_limit_buckets(window_start_ms);
CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_expires ON auth_rate_limit_buckets(expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_lock ON auth_rate_limit_buckets(key_hash, locked_until_ms);
CREATE INDEX IF NOT EXISTS idx_email_otp_lookup ON email_otp_codes(email, purpose, created_at);
CREATE INDEX IF NOT EXISTS idx_email_otp_user ON email_otp_codes(user_id, purpose, created_at);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  customer_ref TEXT UNIQUE,
  user_id TEXT UNIQUE REFERENCES users(id) ON DELETE SET NULL,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  phone TEXT DEFAULT '',
  phone_normalized TEXT DEFAULT '',
  address TEXT DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  state_region TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  nationality TEXT NOT NULL DEFAULT '',
  date_of_birth TEXT DEFAULT '',
  gender TEXT NOT NULL DEFAULT '',
  preferences_json TEXT NOT NULL DEFAULT '{}',
  consent_marketing INTEGER NOT NULL DEFAULT 0,
  privacy_consent_at TEXT,
  loyalty_points INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);
CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone_normalized, business_id);

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  description TEXT DEFAULT '',
  custodian_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive', 'archived')),
  archived_at TEXT,
  archived_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  default_prep_minutes INTEGER NOT NULL DEFAULT 20,
  response_sla_minutes INTEGER NOT NULL DEFAULT 5,
  notification_sound_enabled INTEGER NOT NULL DEFAULT 1,
  notification_prefs_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_departments_business ON departments(business_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_departments_biz_active ON departments(business_id, branch_id) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  role TEXT NOT NULL,
  employee_code TEXT NOT NULL,
  permissions_json TEXT NOT NULL DEFAULT '[]',
  job_title TEXT NOT NULL DEFAULT '',
  emergency_contact TEXT NOT NULL DEFAULT '',
  employment_type TEXT NOT NULL DEFAULT 'full_time',
  base_salary REAL NOT NULL DEFAULT 0,
  pay_frequency TEXT NOT NULL DEFAULT 'monthly',
  tax_rate_pct REAL NOT NULL DEFAULT 0,
  default_allowance REAL NOT NULL DEFAULT 0,
  default_deduction REAL NOT NULL DEFAULT 0,
  delegated_branches_json TEXT NOT NULL DEFAULT '[]',
  permission_overrides_json TEXT NOT NULL DEFAULT '{"grants":[],"revokes":[]}',
  archived_at TEXT,
  archived_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  activated_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended', 'terminated', 'archived')),
  hired_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, employee_code)
);
CREATE INDEX IF NOT EXISTS idx_employees_business ON employees(business_id, department_id);
CREATE INDEX IF NOT EXISTS idx_employees_biz_status_role ON employees(business_id, status, role) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS tables (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  table_number TEXT NOT NULL,
  zone TEXT NOT NULL DEFAULT 'Main Hall',
  capacity INTEGER NOT NULL DEFAULT 4,
  qr_token TEXT,
  status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available', 'occupied', 'reserved')),
  UNIQUE(branch_id, table_number)
);

CREATE TABLE IF NOT EXISTS room_categories (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  base_price REAL NOT NULL,
  max_occupancy INTEGER NOT NULL DEFAULT 2,
  bed_type TEXT DEFAULT '',
  amenities_json TEXT NOT NULL DEFAULT '[]',
  image_url TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  category_id TEXT NOT NULL REFERENCES room_categories(id) ON DELETE RESTRICT,
  room_number TEXT NOT NULL,
  room_name TEXT NOT NULL DEFAULT '',
  floor TEXT DEFAULT '1',
  price_per_night REAL NOT NULL,
  description TEXT DEFAULT '',
  bed_type TEXT NOT NULL DEFAULT '',
  max_occupancy INTEGER NOT NULL DEFAULT 2,
  facilities_json TEXT NOT NULL DEFAULT '[]',
  primary_image_url TEXT NOT NULL DEFAULT '',
  images_json TEXT NOT NULL DEFAULT '[]',
  qr_token TEXT,
  status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available', 'occupied', 'reserved', 'maintenance')),
  housekeeping_status TEXT NOT NULL DEFAULT 'clean' CHECK(housekeeping_status IN ('clean','dirty','inspecting','out_of_order')),
  is_active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(branch_id, room_number)
);
CREATE INDEX IF NOT EXISTS idx_rooms_business ON rooms(business_id, branch_id, status);

CREATE TABLE IF NOT EXISTS reservations (
  id TEXT PRIMARY KEY,
  booking_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE RESTRICT,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  guest_name TEXT NOT NULL,
  guest_phone TEXT NOT NULL DEFAULT '',
  guest_email TEXT NOT NULL DEFAULT '',
  check_in_date TEXT NOT NULL,
  check_out_date TEXT NOT NULL,
  actual_check_in_at TEXT,
  actual_check_out_at TEXT,
  nights INTEGER NOT NULL,
  nightly_rate REAL NOT NULL,
  subtotal REAL NOT NULL,
  tax_amount REAL NOT NULL DEFAULT 0,
  service_charge REAL NOT NULL DEFAULT 0,
  total_amount REAL NOT NULL,
  amount_paid REAL NOT NULL DEFAULT 0,
  balance_due REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN ('pending', 'confirmed', 'checked_in', 'checked_out', 'cancelled')),
  source TEXT NOT NULL DEFAULT 'online' CHECK(source IN ('online', 'walk_in', 'offline_sync')),
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  checked_in_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  checked_out_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  client_tx_id TEXT,
  notes TEXT DEFAULT '',
  folio_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_reservations_business ON reservations(business_id, branch_id, status);
CREATE INDEX IF NOT EXISTS idx_reservations_room_dates ON reservations(room_id, check_in_date, check_out_date);

CREATE TABLE IF NOT EXISTS suppliers (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  contact_person TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  email TEXT DEFAULT '',
  address TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS product_categories (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  default_prep_minutes INTEGER NOT NULL DEFAULT 20
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  category_id TEXT REFERENCES product_categories(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  sku TEXT NOT NULL,
  barcode TEXT DEFAULT '',
  image_url TEXT DEFAULT '',
  description TEXT DEFAULT '',
  product_type TEXT NOT NULL DEFAULT 'retail' CHECK(product_type IN ('prepared_food', 'beverage', 'ingredient', 'retail', 'service')),
  unit TEXT NOT NULL DEFAULT 'pcs',
  purchase_price REAL NOT NULL DEFAULT 0,
  selling_price REAL NOT NULL DEFAULT 0,
  opening_qty REAL NOT NULL DEFAULT 0,
  current_qty REAL NOT NULL DEFAULT 0,
  min_stock_level REAL NOT NULL DEFAULT 5,
  reorder_level REAL NOT NULL DEFAULT 10,
  location_label TEXT DEFAULT '',
  supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL,
  batch_number TEXT DEFAULT '',
  expiry_date TEXT DEFAULT '',
  date_received TEXT DEFAULT '',
  is_recipe_item INTEGER NOT NULL DEFAULT 0,
  is_fractional INTEGER NOT NULL DEFAULT 0,
  bottle_volume_ml REAL DEFAULT 0,
  serving_size_ml REAL DEFAULT 0,
  open_bottle_remaining_ml REAL DEFAULT 0,
  is_popular INTEGER NOT NULL DEFAULT 0,
  special_offer_label TEXT DEFAULT '',
  original_price REAL DEFAULT 0,
  is_available INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  custodian_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  global_catalogue_id TEXT DEFAULT '',
  is_menu_scheduled INTEGER NOT NULL DEFAULT 0,
  prep_time_minutes INTEGER NOT NULL DEFAULT 20,
  daily_stock_limit REAL NOT NULL DEFAULT 0,
  sold_out_manual INTEGER NOT NULL DEFAULT 0,
  sold_out_reason TEXT DEFAULT '',
  availability_updated_by TEXT DEFAULT '',
  availability_updated_at TEXT,
  is_alcoholic INTEGER NOT NULL DEFAULT 0,
  country_of_origin TEXT DEFAULT '',
  preparation_method TEXT DEFAULT '',
  meat_fish_type TEXT DEFAULT '',
  ingredients_tags_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, sku)
);
CREATE INDEX IF NOT EXISTS idx_products_business_dept ON products(business_id, branch_id, department_id);

CREATE TABLE IF NOT EXISTS recipes (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  ingredient_product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  quantity_required REAL NOT NULL,
  unit TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recipes_product ON recipes(product_id);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id TEXT PRIMARY KEY,
  po_number TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'ordered', 'received', 'cancelled')),
  total_cost REAL NOT NULL DEFAULT 0,
  receiving_note TEXT DEFAULT '',
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  received_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  received_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS purchase_order_items (
  id TEXT PRIMARY KEY,
  purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  quantity REAL NOT NULL,
  unit_cost REAL NOT NULL,
  line_total REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS shifts (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  business_date TEXT NOT NULL,
  opened_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  opened_at TEXT NOT NULL DEFAULT (datetime('now')),
  scheduled_close_at TEXT NOT NULL,
  closed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  closed_at TEXT,
  close_type TEXT CHECK(close_type IN ('staff_closed', 'automatically_closed')),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'closed')),
  opening_cash REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_shifts_dept_status ON shifts(business_id, department_id, status);

CREATE TABLE IF NOT EXISTS stock_movements (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
  movement_type TEXT NOT NULL CHECK(movement_type IN ('received', 'transfer_in', 'transfer_out', 'sold', 'consumed', 'damaged', 'expired', 'returned', 'adjusted', 'wastage', 'physical_count')),
  quantity_delta REAL NOT NULL,
  previous_qty REAL NOT NULL,
  new_qty REAL NOT NULL,
  unit_cost REAL NOT NULL DEFAULT 0,
  reference_type TEXT DEFAULT '',
  reference_id TEXT DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  performed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  client_tx_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_stock_movements_prod ON stock_movements(business_id, product_id, created_at);
CREATE INDEX IF NOT EXISTS idx_stock_movements_shift ON stock_movements(shift_id);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT DEFAULT 'Walk-in Guest',
  order_type TEXT NOT NULL DEFAULT 'dine_in' CHECK(order_type IN ('dine_in', 'takeaway', 'pickup', 'delivery', 'room_service', 'service', 'event_group')),
  table_id TEXT REFERENCES tables(id) ON DELETE SET NULL,
  room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  table_or_room_label TEXT DEFAULT '',
  special_instructions TEXT DEFAULT '',
  subtotal REAL NOT NULL DEFAULT 0,
  discount_amount REAL NOT NULL DEFAULT 0,
  tax_amount REAL NOT NULL DEFAULT 0,
  service_charge REAL NOT NULL DEFAULT 0,
  delivery_fee REAL NOT NULL DEFAULT 0,
  delivery_address TEXT DEFAULT '',
  delivery_instructions TEXT DEFAULT '',
  delivery_zone_id TEXT,
  customer_lat REAL,
  customer_lng REAL,
  total_amount REAL NOT NULL DEFAULT 0,
  amount_paid REAL NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid', 'partial', 'paid', 'refunded')),
  payment_choice TEXT DEFAULT '',
  gateway_ref TEXT DEFAULT '',
  gateway_provider TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'served', 'completed', 'cancelled', 'rejected')),
  fulfillment_stage TEXT DEFAULT '',
  estimated_prep_minutes INTEGER,
  estimated_ready_at TEXT,
  estimated_delivery_at TEXT,
  rejection_reason TEXT DEFAULT '',
  folio_id TEXT,
  client_tx_id TEXT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_orders_business ON orders(business_id, branch_id, created_at);

CREATE TABLE IF NOT EXISTS department_orders (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'served', 'completed', 'cancelled', 'rejected')),
  subtotal REAL NOT NULL DEFAULT 0,
  handled_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  estimated_prep_minutes INTEGER,
  estimated_ready_at TEXT,
  accepted_by_user_id TEXT,
  accepted_by_name TEXT DEFAULT '',
  accepted_at TEXT,
  rejected_by_user_id TEXT,
  rejected_by_name TEXT DEFAULT '',
  rejected_at TEXT,
  rejection_reason TEXT DEFAULT '',
  prep_started_at TEXT,
  prep_completed_at TEXT,
  response_deadline_at TEXT,
  escalated_at TEXT,
  escalation_reason TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_dept_orders_dept ON department_orders(business_id, department_id, status);

CREATE TABLE IF NOT EXISTS order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  department_order_id TEXT NOT NULL REFERENCES department_orders(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  product_name TEXT NOT NULL,
  quantity REAL NOT NULL,
  serving_unit TEXT NOT NULL DEFAULT 'unit',
  unit_price REAL NOT NULL,
  unit_cost REAL NOT NULL DEFAULT 0,
  line_total REAL NOT NULL,
  line_cost REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'received',
  is_complimentary INTEGER NOT NULL DEFAULT 0,
  inventory_deducted INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  payment_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE RESTRICT,
  reservation_id TEXT REFERENCES reservations(id) ON DELETE RESTRICT,
  folio_id TEXT,
  folio_charge_id TEXT,
  receipt_number TEXT DEFAULT '',
  payment_method TEXT NOT NULL CHECK(payment_method IN ('cash', 'pos_card', 'bank_transfer', 'paystack', 'flutterwave', 'virtual_account', 'online')),
  payment_type TEXT NOT NULL DEFAULT 'payment' CHECK(payment_type IN ('payment', 'deposit', 'refund', 'reversal')),
  amount REAL NOT NULL,
  platform_fee_amount REAL NOT NULL DEFAULT 0,
  net_business_amount REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('completed', 'pending', 'failed')),
  reconciliation_status TEXT NOT NULL DEFAULT 'successful',
  gateway_used TEXT DEFAULT '',
  bank_account_id TEXT DEFAULT '',
  provider_ref TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  recorded_by_name TEXT DEFAULT '',
  cashier_session_id TEXT,
  client_tx_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_payments_business_shift ON payments(business_id, shift_id, created_at);

CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  amount REAL NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'cash',
  expense_date TEXT NOT NULL,
  recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  cashier_session_id TEXT,
  receipt_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'approved' CHECK(status IN ('pending_approval','approved','rejected')),
  rejection_reason TEXT NOT NULL DEFAULT '',
  is_recurring INTEGER NOT NULL DEFAULT 0,
  recurrence_interval TEXT NOT NULL DEFAULT '',
  next_due_date TEXT NOT NULL DEFAULT '',
  maintenance_request_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS daily_closing_reports (
  id TEXT PRIMARY KEY,
  report_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  shift_id TEXT NOT NULL UNIQUE REFERENCES shifts(id) ON DELETE RESTRICT,
  business_date TEXT NOT NULL,
  close_type TEXT NOT NULL CHECK(close_type IN ('staff_closed', 'automatically_closed')),
  closed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  closed_by_name TEXT NOT NULL,
  closed_at TEXT NOT NULL,
  items_sold_count REAL NOT NULL DEFAULT 0,
  gross_sales REAL NOT NULL DEFAULT 0,
  discounts_total REAL NOT NULL DEFAULT 0,
  net_sales REAL NOT NULL DEFAULT 0,
  cash_total REAL NOT NULL DEFAULT 0,
  card_total REAL NOT NULL DEFAULT 0,
  transfer_total REAL NOT NULL DEFAULT 0,
  digital_total REAL NOT NULL DEFAULT 0,
  outstanding_total REAL NOT NULL DEFAULT 0,
  refunds_total REAL NOT NULL DEFAULT 0,
  returns_total REAL NOT NULL DEFAULT 0,
  complimentary_total REAL NOT NULL DEFAULT 0,
  damaged_total REAL NOT NULL DEFAULT 0,
  wastage_total REAL NOT NULL DEFAULT 0,
  declared_cash REAL DEFAULT 0,
  cash_variance REAL DEFAULT 0,
  stock_summary_json TEXT NOT NULL DEFAULT '[]',
  financial_summary_json TEXT NOT NULL DEFAULT '{}',
  is_locked INTEGER NOT NULL DEFAULT 1,
  reopened_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reopen_reason TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_closing_reports_business ON daily_closing_reports(business_id, department_id, business_date);

CREATE TABLE IF NOT EXISTS loss_prevention_alerts (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  employee_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  alert_type TEXT NOT NULL,
  risk_level TEXT NOT NULL CHECK(risk_level IN ('low', 'medium', 'high', 'critical')),
  transaction_ref TEXT DEFAULT '',
  expected_value REAL DEFAULT 0,
  actual_value REAL DEFAULT 0,
  difference REAL DEFAULT 0,
  explanation TEXT NOT NULL,
  investigation_status TEXT NOT NULL DEFAULT 'open' CHECK(investigation_status IN ('open', 'investigating', 'resolved', 'dismissed')),
  resolution_notes TEXT DEFAULT '',
  reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_lp_alerts_business ON loss_prevention_alerts(business_id, investigation_status, risk_level);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT 'System',
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  previous_value_json TEXT,
  new_value_json TEXT,
  device_info TEXT DEFAULT '',
  ip_address TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_business ON audit_logs(business_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_biz_action_created ON audit_logs(business_id, action, created_at DESC);
CREATE TRIGGER IF NOT EXISTS trg_audit_logs_prevent_update
BEFORE UPDATE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'Audit logs are immutable and cannot be modified.');
END;
CREATE TRIGGER IF NOT EXISTS trg_audit_logs_prevent_delete
BEFORE DELETE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'Audit logs are immutable and cannot be deleted.');
END;
CREATE TRIGGER IF NOT EXISTS trg_branches_sync_status_on_insert
AFTER INSERT ON branches
WHEN (NEW.is_active = 0 AND NEW.status = 'active') OR (NEW.status != 'active' AND NEW.is_active = 1)
BEGIN
  UPDATE branches
  SET status = CASE WHEN NEW.is_active = 0 AND NEW.status = 'active' THEN 'temporarily_closed' ELSE NEW.status END,
      is_active = CASE WHEN (CASE WHEN NEW.is_active = 0 AND NEW.status = 'active' THEN 'temporarily_closed' ELSE NEW.status END) = 'active' THEN 1 ELSE 0 END
  WHERE id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS trg_branches_sync_status_on_status_update
AFTER UPDATE OF status ON branches
WHEN NEW.is_active != CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END
BEGIN
  UPDATE branches
  SET is_active = CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END,
      updated_at = datetime('now')
  WHERE id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS trg_branches_sync_status_on_active_update
AFTER UPDATE OF is_active ON branches
WHEN (NEW.is_active = 1 AND NEW.status != 'active') OR (NEW.is_active = 0 AND NEW.status = 'active')
BEGIN
  UPDATE branches
  SET status = CASE WHEN NEW.is_active = 1 THEN 'active' ELSE 'temporarily_closed' END,
      updated_at = datetime('now')
  WHERE id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS trg_departments_sync_status_on_insert
AFTER INSERT ON departments
WHEN (NEW.is_active = 0 AND NEW.status = 'active') OR (NEW.status != 'active' AND NEW.is_active = 1)
BEGIN
  UPDATE departments
  SET status = CASE WHEN NEW.is_active = 0 AND NEW.status = 'active' THEN 'inactive' ELSE NEW.status END,
      is_active = CASE WHEN (CASE WHEN NEW.is_active = 0 AND NEW.status = 'active' THEN 'inactive' ELSE NEW.status END) = 'active' THEN 1 ELSE 0 END
  WHERE id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS trg_departments_sync_status_on_status_update
AFTER UPDATE OF status ON departments
WHEN NEW.is_active != CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END
BEGIN
  UPDATE departments
  SET is_active = CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END,
      updated_at = datetime('now')
  WHERE id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS trg_departments_sync_status_on_active_update
AFTER UPDATE OF is_active ON departments
WHEN (NEW.is_active = 1 AND NEW.status != 'active') OR (NEW.is_active = 0 AND NEW.status = 'active')
BEGIN
  UPDATE departments
  SET status = CASE WHEN NEW.is_active = 1 THEN 'active' ELSE 'inactive' END,
      updated_at = datetime('now')
  WHERE id = NEW.id;
END;

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  recipient_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  recipient_role TEXT DEFAULT '',
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  link_url TEXT DEFAULT '',
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(recipient_user_id, is_read, created_at);

CREATE TABLE IF NOT EXISTS customer_reviews (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL CHECK(rating >= 1 AND rating <= 5),
  comment TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sync_receipts (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  client_tx_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  server_entity_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'committed',
  response_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, client_tx_id)
);

CREATE TABLE IF NOT EXISTS payment_provider_configs (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('paystack', 'flutterwave')),
  public_key TEXT DEFAULT '',
  secret_key_encrypted TEXT DEFAULT '',
  encryption_key_encrypted TEXT DEFAULT '',
  webhook_secret_encrypted TEXT DEFAULT '',
  is_enabled INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'test',
  connection_status TEXT NOT NULL DEFAULT 'disconnected',
  merchant_name TEXT DEFAULT '',
  merchant_email TEXT DEFAULT '',
  merchant_id TEXT DEFAULT '',
  supports_virtual_accounts INTEGER NOT NULL DEFAULT 0,
  last_verified_at TEXT,
  last_transaction_at TEXT,
  disconnected_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, provider)
);

CREATE TABLE IF NOT EXISTS business_bank_accounts (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
  bank_name TEXT NOT NULL,
  bank_code TEXT DEFAULT '',
  account_name TEXT NOT NULL,
  account_number TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'current' CHECK(account_type IN ('current', 'savings', 'corporate', 'domiciliary')),
  currency TEXT NOT NULL DEFAULT 'NGN',
  purpose TEXT NOT NULL DEFAULT 'main' CHECK(purpose IN ('main', 'accommodation', 'restaurant', 'bar', 'operational')),
  is_default INTEGER NOT NULL DEFAULT 0,
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK(verification_status IN ('pending', 'verified', 'failed')),
  verified_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bank_accounts_biz ON business_bank_accounts(business_id, is_active, purpose);

CREATE TABLE IF NOT EXISTS business_payment_methods (
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  method_key TEXT NOT NULL CHECK(method_key IN ('paystack', 'flutterwave', 'bank_transfer', 'virtual_account', 'cash', 'pos_card', 'charge_to_room')),
  is_enabled INTEGER NOT NULL DEFAULT 1,
  display_name TEXT DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (business_id, method_key)
);

CREATE TABLE IF NOT EXISTS bank_transfer_submissions (
  id TEXT PRIMARY KEY,
  submission_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  bank_account_id TEXT REFERENCES business_bank_accounts(id) ON DELETE SET NULL,
  folio_id TEXT REFERENCES customer_folios(id) ON DELETE SET NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  reservation_id TEXT REFERENCES reservations(id) ON DELETE SET NULL,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL DEFAULT 'Guest',
  expected_amount REAL NOT NULL DEFAULT 0,
  transfer_reference TEXT NOT NULL,
  sender_name TEXT DEFAULT '',
  evidence_note TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'awaiting_verification' CHECK(status IN ('awaiting_verification', 'verified_paid', 'rejected')),
  verification_mode TEXT NOT NULL DEFAULT 'manual' CHECK(verification_mode IN ('manual', 'automatic')),
  reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by_name TEXT DEFAULT '',
  review_notes TEXT DEFAULT '',
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_transfer_sub_biz ON bank_transfer_submissions(business_id, status, created_at);

CREATE TABLE IF NOT EXISTS virtual_payment_accounts (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  folio_id TEXT REFERENCES customer_folios(id) ON DELETE SET NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  reservation_id TEXT REFERENCES reservations(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT 'paystack',
  bank_name TEXT NOT NULL,
  account_number TEXT NOT NULL,
  account_name TEXT NOT NULL,
  transaction_ref TEXT NOT NULL UNIQUE,
  expected_amount REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'settled', 'expired')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_virtual_acc_biz ON virtual_payment_accounts(business_id, transaction_ref, status);

CREATE TABLE IF NOT EXISTS platform_subscription_ledger (
  id TEXT PRIMARY KEY,
  invoice_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  invoice_id TEXT REFERENCES subscription_invoices(id) ON DELETE SET NULL,
  payment_id TEXT REFERENCES subscription_payments(id) ON DELETE SET NULL,
  plan_name TEXT NOT NULL DEFAULT 'Standard Hospitality SaaS',
  billing_period TEXT NOT NULL DEFAULT 'annual',
  entry_type TEXT NOT NULL DEFAULT 'charge' CHECK(entry_type IN ('charge', 'refund', 'adjustment')),
  amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL DEFAULT 'paid' CHECK(status IN ('pending', 'paid', 'failed', 'refunded')),
  provider TEXT NOT NULL DEFAULT '',
  payment_ref TEXT DEFAULT '',
  refund_ref TEXT NOT NULL DEFAULT '',
  reconciliation_status TEXT NOT NULL DEFAULT 'unreconciled' CHECK(reconciliation_status IN ('unreconciled', 'matched', 'mismatch', 'manual_reconciled')),
  reconciled_at TEXT,
  reconciled_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS cashier_sessions (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
  cashier_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cashier_name TEXT NOT NULL,
  opening_cash REAL NOT NULL DEFAULT 0,
  cash_sales REAL NOT NULL DEFAULT 0,
  cash_refunds REAL NOT NULL DEFAULT 0,
  cash_expenses REAL NOT NULL DEFAULT 0,
  expected_cash REAL NOT NULL DEFAULT 0,
  actual_cash REAL,
  cash_variance REAL DEFAULT 0,
  notes TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'closed')),
  opened_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cashier_sessions_biz ON cashier_sessions(business_id, branch_id, cashier_user_id, status);

CREATE TABLE IF NOT EXISTS stock_count_audits (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
  expected_qty REAL NOT NULL,
  counted_qty REAL NOT NULL,
  variance_qty REAL NOT NULL,
  variance_value REAL NOT NULL DEFAULT 0,
  custodian_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  custodian_name TEXT DEFAULT 'Unassigned',
  counted_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  counted_by_name TEXT NOT NULL,
  investigation_status TEXT NOT NULL DEFAULT 'ok' CHECK(investigation_status IN ('ok', 'flagged', 'investigating', 'resolved')),
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_stock_audits_biz ON stock_count_audits(business_id, branch_id, created_at);

CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  requested_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requested_by_name TEXT NOT NULL,
  request_type TEXT NOT NULL CHECK(request_type IN ('refund', 'price_change', 'inventory_adjustment', 'sale_reversal')),
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
  reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by_name TEXT DEFAULT '',
  review_notes TEXT DEFAULT '',
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_approvals_biz ON approval_requests(business_id, branch_id, status, created_at);

CREATE TABLE IF NOT EXISTS customer_folios (
  id TEXT PRIMARY KEY,
  folio_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT DEFAULT '',
  folio_type TEXT NOT NULL DEFAULT 'walk_in_bill' CHECK(folio_type IN ('room_folio', 'table_bill', 'walk_in_bill', 'takeaway_bill')),
  location_type TEXT NOT NULL DEFAULT 'walk_in',
  reservation_id TEXT REFERENCES reservations(id) ON DELETE SET NULL,
  room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  table_id TEXT REFERENCES tables(id) ON DELETE SET NULL,
  location_label TEXT DEFAULT '',
  total_charges REAL NOT NULL DEFAULT 0,
  total_discounts REAL NOT NULL DEFAULT 0,
  total_paid REAL NOT NULL DEFAULT 0,
  total_refunded REAL NOT NULL DEFAULT 0,
  balance_due REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'partial', 'paid', 'closed')),
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_folios_biz ON customer_folios(business_id, branch_id, status, customer_id);
CREATE INDEX IF NOT EXISTS idx_folios_location ON customer_folios(business_id, room_id, table_id);

CREATE TABLE IF NOT EXISTS folio_charges (
  id TEXT PRIMARY KEY,
  charge_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  folio_id TEXT NOT NULL REFERENCES customer_folios(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  department_name TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK(source_type IN ('reservation', 'order', 'manual_service')),
  source_id TEXT NOT NULL,
  description TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 1,
  unit_price REAL NOT NULL DEFAULT 0,
  tax_amount REAL NOT NULL DEFAULT 0,
  service_charge REAL NOT NULL DEFAULT 0,
  discount_amount REAL NOT NULL DEFAULT 0,
  total_amount REAL NOT NULL DEFAULT 0,
  amount_paid REAL NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid', 'partial', 'paid', 'refunded', 'reversed')),
  location_label TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  employee_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  employee_name TEXT NOT NULL DEFAULT 'Staff',
  client_tx_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_folio_charges_folio ON folio_charges(business_id, folio_id, department_id, payment_status);
CREATE INDEX IF NOT EXISTS idx_folio_charges_created ON folio_charges(business_id, created_at);

CREATE TABLE IF NOT EXISTS subscription_plans (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  annual_price REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  duration_days INTEGER NOT NULL DEFAULT 365,
  max_staff INTEGER NOT NULL DEFAULT 3,
  max_branches INTEGER NOT NULL DEFAULT 1,
  billing_interval TEXT NOT NULL DEFAULT 'annual' CHECK(billing_interval IN ('monthly', 'quarterly', 'annual')),
  trial_duration_days INTEGER NOT NULL DEFAULT 7,
  max_storage_mb INTEGER NOT NULL DEFAULT 2048,
  restricted_modules_json TEXT NOT NULL DEFAULT '[]',
  upgrade_policy TEXT NOT NULL DEFAULT 'immediate_prorated',
  downgrade_policy TEXT NOT NULL DEFAULT 'end_of_cycle',
  features_json TEXT NOT NULL DEFAULT '[]',
  promo_discount_pct REAL NOT NULL DEFAULT 0,
  promo_label TEXT NOT NULL DEFAULT '',
  is_custom INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_archived INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS promotional_offers (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  discount_type TEXT NOT NULL CHECK(discount_type IN ('percentage', 'fixed')),
  discount_value REAL NOT NULL DEFAULT 0,
  applicable_plan_code TEXT NOT NULL DEFAULT '',
  max_redemptions INTEGER NOT NULL DEFAULT 0,
  redemptions_count INTEGER NOT NULL DEFAULT 0,
  valid_from TEXT,
  valid_until TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES subscription_plans(id),
  plan_code TEXT NOT NULL,
  plan_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending_payment', 'active', 'expiring_soon', 'grace_period', 'expired', 'suspended', 'cancelled')),
  is_trial INTEGER NOT NULL DEFAULT 0,
  trial_duration_days INTEGER NOT NULL DEFAULT 7,
  trial_started_at TEXT,
  trial_ends_at TEXT,
  trial_converted_at TEXT,
  annual_price REAL NOT NULL DEFAULT 0,
  billing_interval TEXT NOT NULL DEFAULT 'annual',
  currency TEXT NOT NULL DEFAULT 'NGN',
  max_staff INTEGER NOT NULL DEFAULT 3,
  max_branches INTEGER NOT NULL DEFAULT 1,
  features_json TEXT NOT NULL DEFAULT '[]',
  starts_at TEXT,
  expires_at TEXT,
  grace_period_days INTEGER NOT NULL DEFAULT 7,
  grace_ends_at TEXT,
  auto_renew_consent INTEGER NOT NULL DEFAULT 0,
  suspended_at TEXT,
  suspension_reason TEXT NOT NULL DEFAULT '',
  cancelled_at TEXT,
  cancellation_reason TEXT NOT NULL DEFAULT '',
  last_reminder_stage TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_biz ON subscriptions(business_id, status, expires_at);

CREATE TABLE IF NOT EXISTS licences (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  licence_number TEXT NOT NULL UNIQUE,
  plan_name TEXT NOT NULL,
  issued_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending', 'active', 'expiring_soon', 'grace_period', 'expired', 'suspended', 'cancelled')),
  authorized_staff INTEGER NOT NULL DEFAULT 3,
  authorized_branches INTEGER NOT NULL DEFAULT 1,
  features_json TEXT NOT NULL DEFAULT '[]',
  verification_hash TEXT NOT NULL DEFAULT '',
  issued_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TEXT,
  revoked_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  revocation_reason TEXT NOT NULL DEFAULT '',
  renewal_count INTEGER NOT NULL DEFAULT 0,
  last_validated_at TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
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
  subtotal_amount REAL NOT NULL DEFAULT 0,
  discount_amount REAL NOT NULL DEFAULT 0,
  promo_code TEXT NOT NULL DEFAULT '',
  total_amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL CHECK(status IN ('unpaid', 'pending_verification', 'paid', 'failed', 'refunded', 'cancelled')),
  due_date TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT,
  receipt_number TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sub_invoices_biz ON subscription_invoices(business_id, status, created_at);

CREATE TABLE IF NOT EXISTS subscription_payments (
  id TEXT PRIMARY KEY,
  payment_ref TEXT NOT NULL UNIQUE,
  invoice_id TEXT NOT NULL REFERENCES subscription_invoices(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK(provider IN ('paystack', 'flutterwave', 'bank_transfer', 'manual_comp')),
  amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL CHECK(status IN ('initiated', 'pending_verification', 'paid', 'failed', 'refunded', 'rejected')),
  provider_ref TEXT NOT NULL DEFAULT '',
  payer_email TEXT NOT NULL DEFAULT '',
  transfer_sender_name TEXT NOT NULL DEFAULT '',
  transfer_bank_name TEXT NOT NULL DEFAULT '',
  transfer_proof_url TEXT NOT NULL DEFAULT '',
  verified_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  verified_by_name TEXT NOT NULL DEFAULT '',
  verified_at TEXT,
  rejection_reason TEXT NOT NULL DEFAULT '',
  receipt_number TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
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
  event_type TEXT NOT NULL DEFAULT '',
  provider_event_id TEXT NOT NULL DEFAULT '',
  signature_valid INTEGER NOT NULL DEFAULT 1,
  error_message TEXT NOT NULL DEFAULT '',
  retry_count INTEGER NOT NULL DEFAULT 0,
  replayed_at TEXT,
  replayed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  processed_at TEXT NOT NULL DEFAULT (datetime('now'))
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
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sub_notif_biz ON subscription_notifications(business_id, created_at);

CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL DEFAULT '{}',
  updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS business_onboarding_steps (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  step_key TEXT NOT NULL,
  title TEXT NOT NULL,
  is_completed INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT,
  UNIQUE(business_id, step_key)
);

CREATE TABLE IF NOT EXISTS global_food_catalogue (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  super_category TEXT NOT NULL,
  sub_category TEXT NOT NULL,
  country_of_origin TEXT NOT NULL DEFAULT 'Nigeria',
  department_type TEXT NOT NULL DEFAULT 'kitchen' CHECK(department_type IN ('kitchen', 'bar')),
  product_type TEXT NOT NULL DEFAULT 'prepared_food' CHECK(product_type IN ('prepared_food', 'beverage', 'ingredient')),
  default_unit TEXT NOT NULL DEFAULT 'plate',
  description TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '',
  ingredients_json TEXT NOT NULL DEFAULT '[]',
  meat_fish_type TEXT NOT NULL DEFAULT '',
  preparation_options_json TEXT NOT NULL DEFAULT '[]',
  is_alcoholic INTEGER NOT NULL DEFAULT 0,
  suggested_price REAL NOT NULL DEFAULT 0,
  brand TEXT NOT NULL DEFAULT '',
  barcode TEXT NOT NULL DEFAULT '',
  sku TEXT NOT NULL DEFAULT '',
  size_label TEXT NOT NULL DEFAULT '',
  bottle_volume_ml REAL NOT NULL DEFAULT 0,
  serving_size_ml REAL NOT NULL DEFAULT 0,
  available_sizes_json TEXT NOT NULL DEFAULT '[]',
  is_fractional INTEGER NOT NULL DEFAULT 0,
  abv REAL NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_global_catalogue_cat ON global_food_catalogue(super_category, country_of_origin, is_active);

CREATE TABLE IF NOT EXISTS meal_periods (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE CASCADE,
  period_key TEXT NOT NULL,
  name TEXT NOT NULL,
  start_time TEXT NOT NULL DEFAULT '07:00',
  end_time TEXT NOT NULL DEFAULT '11:00',
  is_24_hours INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_meal_periods_biz ON meal_periods(business_id, branch_id);

CREATE TABLE IF NOT EXISTS menu_schedules (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  day_of_week INTEGER NOT NULL CHECK(day_of_week BETWEEN 0 AND 6),
  meal_period_key TEXT NOT NULL DEFAULT 'all_day',
  daily_qty_cap REAL NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_menu_schedules_biz ON menu_schedules(business_id, branch_id, day_of_week, is_active);

CREATE TABLE IF NOT EXISTS special_menu_overrides (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE CASCADE,
  override_date TEXT NOT NULL,
  title TEXT NOT NULL,
  occasion_type TEXT NOT NULL DEFAULT 'special',
  replace_regular_menu INTEGER NOT NULL DEFAULT 1,
  notes TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_special_overrides_biz ON special_menu_overrides(business_id, override_date, is_active);

CREATE TABLE IF NOT EXISTS special_menu_override_items (
  id TEXT PRIMARY KEY,
  override_id TEXT NOT NULL REFERENCES special_menu_overrides(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  special_price REAL,
  meal_period_key TEXT NOT NULL DEFAULT 'all_day',
  daily_qty_cap REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS menu_publish_logs (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  timezone TEXT NOT NULL,
  published_items_count INTEGER NOT NULL DEFAULT 0,
  override_id TEXT,
  status TEXT NOT NULL DEFAULT 'published',
  published_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, branch_id, local_date)
);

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
  last_delivered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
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
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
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
  scheduled_for TEXT,
  started_at TEXT,
  completed_at TEXT,
  cancelled_at TEXT,
  total_recipients INTEGER NOT NULL DEFAULT 0,
  queued_count INTEGER NOT NULL DEFAULT 0,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  delivered_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  bounced_count INTEGER NOT NULL DEFAULT 0,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL DEFAULT 'GNV Super Admin',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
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
  next_retry_at TEXT,
  sent_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  sent_by_name TEXT NOT NULL DEFAULT 'GNV System',
  accepted_at TEXT,
  delivered_at TEXT,
  bounced_at TEXT,
  failed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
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
  processed_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_email_webhooks_msgid ON email_webhook_events(provider_message_id, event_type);

CREATE TABLE IF NOT EXISTS guest_registrations (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  reservation_id TEXT UNIQUE REFERENCES reservations(id) ON DELETE CASCADE,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  phone_normalized TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  state_region TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  nationality TEXT NOT NULL DEFAULT '',
  date_of_birth TEXT NOT NULL DEFAULT '',
  gender TEXT NOT NULL DEFAULT '',
  id_type TEXT NOT NULL DEFAULT '' CHECK(id_type IN ('', 'nin', 'drivers_licence', 'international_passport', 'other_government_id')),
  id_number_encrypted TEXT NOT NULL DEFAULT '',
  id_number_masked TEXT NOT NULL DEFAULT '',
  id_issuing_country TEXT NOT NULL DEFAULT '',
  id_expiry_date TEXT NOT NULL DEFAULT '',
  id_expiry_status TEXT NOT NULL DEFAULT 'not_provided',
  id_document_storage_path TEXT NOT NULL DEFAULT '',
  id_document_storage_provider TEXT NOT NULL DEFAULT 'local_encrypted',
  id_document_mime TEXT NOT NULL DEFAULT '',
  id_document_retention_until TEXT,
  id_document_deleted_at TEXT,
  id_purge_attempts INTEGER NOT NULL DEFAULT 0,
  id_purge_last_error TEXT NOT NULL DEFAULT '',
  id_verified_at TEXT,
  id_verified_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  privacy_consent_given INTEGER NOT NULL DEFAULT 0,
  privacy_consent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_guest_registrations_business ON guest_registrations(business_id, created_at);
CREATE INDEX IF NOT EXISTS idx_guest_registrations_phone ON guest_registrations(business_id, phone_normalized);
CREATE INDEX IF NOT EXISTS idx_guest_registrations_customer ON guest_registrations(business_id, customer_id);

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
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_staff_notif_prefs_biz ON staff_notification_preferences(business_id);

CREATE TABLE IF NOT EXISTS order_eta_history (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  department_order_id TEXT REFERENCES department_orders(id) ON DELETE CASCADE,
  delivery_id TEXT,
  previous_minutes INTEGER,
  new_minutes INTEGER NOT NULL,
  estimated_ready_at TEXT,
  estimated_arrival_at TEXT,
  reason TEXT NOT NULL DEFAULT '',
  changed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  changed_by_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_order_eta_history_order ON order_eta_history(order_id, created_at);

CREATE TABLE IF NOT EXISTS delivery_zones (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  delivery_fee REAL NOT NULL DEFAULT 0,
  per_km_fee REAL NOT NULL DEFAULT 0,
  min_order_amount REAL NOT NULL DEFAULT 0,
  free_delivery_threshold REAL NOT NULL DEFAULT 0,
  busy_surcharge REAL NOT NULL DEFAULT 0,
  max_distance_km REAL NOT NULL DEFAULT 25,
  estimated_delivery_minutes INTEGER NOT NULL DEFAULT 40,
  active_days_json TEXT NOT NULL DEFAULT '[0,1,2,3,4,5,6]',
  active_start_time TEXT NOT NULL DEFAULT '00:00',
  active_end_time TEXT NOT NULL DEFAULT '23:59',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_delivery_zones_biz ON delivery_zones(business_id, branch_id, is_active);

CREATE TABLE IF NOT EXISTS external_delivery_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  service_areas_json TEXT NOT NULL DEFAULT '[]',
  base_fee REAL NOT NULL DEFAULT 1000,
  per_km_fee REAL NOT NULL DEFAULT 150,
  platform_commission_pct REAL NOT NULL DEFAULT 10,
  is_active INTEGER NOT NULL DEFAULT 1,
  approval_status TEXT NOT NULL DEFAULT 'approved' CHECK(approval_status IN ('pending', 'approved', 'suspended')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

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
  last_latitude REAL,
  last_longitude REAL,
  last_location_at TEXT,
  rating_avg REAL NOT NULL DEFAULT 5.0,
  completed_deliveries INTEGER NOT NULL DEFAULT 0,
  failed_deliveries INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_riders_biz ON riders(business_id, branch_id, availability_status, account_status);
CREATE INDEX IF NOT EXISTS idx_riders_pool ON riders(rider_type, availability_status, account_status, is_approved);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  delivery_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  rider_id TEXT REFERENCES riders(id) ON DELETE SET NULL,
  external_provider_id TEXT REFERENCES external_delivery_providers(id) ON DELETE SET NULL,
  assignment_mode TEXT NOT NULL DEFAULT 'manual' CHECK(assignment_mode IN ('manual', 'auto_inhouse', 'external_pool', 'hybrid')),
  zone_id TEXT REFERENCES delivery_zones(id) ON DELETE SET NULL,
  pickup_address TEXT NOT NULL DEFAULT '',
  pickup_lat REAL,
  pickup_lng REAL,
  delivery_address TEXT NOT NULL DEFAULT '',
  delivery_lat REAL,
  delivery_lng REAL,
  delivery_instructions TEXT NOT NULL DEFAULT '',
  delivery_fee REAL NOT NULL DEFAULT 0,
  delivery_fee_bearer TEXT NOT NULL DEFAULT 'customer',
  rider_payout_amount REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'awaiting_prep' CHECK(status IN (
    'awaiting_prep', 'awaiting_rider', 'rider_assigned', 'accepted_by_rider',
    'arrived_at_pickup', 'picked_up', 'on_the_way', 'arrived_at_destination',
    'delivered', 'completed', 'cancelled', 'failed'
  )),
  estimated_pickup_at TEXT,
  estimated_arrival_at TEXT,
  tracking_enabled INTEGER NOT NULL DEFAULT 0,
  last_latitude REAL,
  last_longitude REAL,
  last_location_at TEXT,
  cash_expected REAL NOT NULL DEFAULT 0,
  cash_collected REAL NOT NULL DEFAULT 0,
  cash_remitted REAL NOT NULL DEFAULT 0,
  cash_reconciliation_status TEXT NOT NULL DEFAULT 'not_applicable' CHECK(cash_reconciliation_status IN ('not_applicable', 'pending', 'collected', 'partial', 'reconciled')),
  assigned_at TEXT,
  accepted_at TEXT,
  arrived_pickup_at TEXT,
  picked_up_at TEXT,
  on_the_way_at TEXT,
  arrived_dest_at TEXT,
  delivered_at TEXT,
  completed_at TEXT,
  cancelled_at TEXT,
  cancellation_reason TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_deliveries_biz_status ON deliveries(business_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_rider_status ON deliveries(rider_id, status);
CREATE INDEX IF NOT EXISTS idx_deliveries_customer ON deliveries(customer_id, created_at);

CREATE TABLE IF NOT EXISTS rider_assignments (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  assignment_type TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'accepted', 'declined', 'reassigned', 'completed', 'cancelled')),
  decline_reason TEXT NOT NULL DEFAULT '',
  assigned_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  responded_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_rider_assignments_del ON rider_assignments(delivery_id, created_at);
CREATE INDEX IF NOT EXISTS idx_rider_assignments_rider ON rider_assignments(rider_id, status);

CREATE TABLE IF NOT EXISTS delivery_location_updates (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  accuracy_m REAL DEFAULT 0,
  heading REAL DEFAULT 0,
  speed_mps REAL DEFAULT 0,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_delivery_locs_del ON delivery_location_updates(delivery_id, recorded_at);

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
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_delivery_issues_biz ON delivery_issues(business_id, status, created_at);

CREATE TABLE IF NOT EXISTS rider_cash_ledger (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  entry_type TEXT NOT NULL CHECK(entry_type IN ('cash_collected', 'cash_remitted', 'rider_payout', 'delivery_fee')),
  amount REAL NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'cash',
  notes TEXT NOT NULL DEFAULT '',
  recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  recorded_by_name TEXT NOT NULL DEFAULT '',
  shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
  dedupe_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_rider_cash_ledger_biz ON rider_cash_ledger(business_id, rider_id, created_at);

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
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cust_notif_logs_order ON customer_notification_logs(order_id, created_at);

CREATE TABLE IF NOT EXISTS purchase_requests (
  id TEXT PRIMARY KEY,
  request_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  requested_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  items_json TEXT NOT NULL DEFAULT '[]',
  estimated_total REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','ordered')),
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  rejection_reason TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_purchase_requests_biz ON purchase_requests(business_id, status, created_at);

CREATE TABLE IF NOT EXISTS supplier_invoices (
  id TEXT PRIMARY KEY,
  invoice_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  purchase_order_id TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
  grn_number TEXT NOT NULL DEFAULT '',
  subtotal REAL NOT NULL DEFAULT 0,
  tax_amount REAL NOT NULL DEFAULT 0,
  total_amount REAL NOT NULL DEFAULT 0,
  amount_paid REAL NOT NULL DEFAULT 0,
  balance_due REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'unpaid' CHECK(status IN ('unpaid','partial','paid','disputed')),
  due_date TEXT NOT NULL DEFAULT '',
  receipt_url TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_supplier_invoices_biz ON supplier_invoices(business_id, supplier_id, status);

CREATE TABLE IF NOT EXISTS supplier_payments (
  id TEXT PRIMARY KEY,
  payment_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  supplier_invoice_id TEXT NOT NULL REFERENCES supplier_invoices(id) ON DELETE CASCADE,
  amount REAL NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'bank_transfer',
  reference_note TEXT NOT NULL DEFAULT '',
  paid_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  dedupe_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_supplier_payments_biz ON supplier_payments(business_id, supplier_invoice_id);

CREATE TABLE IF NOT EXISTS employee_attendance (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attendance_date TEXT NOT NULL,
  clock_in_at TEXT NOT NULL DEFAULT (datetime('now')),
  clock_out_at TEXT,
  status TEXT NOT NULL DEFAULT 'present' CHECK(status IN ('present','late','half_day','absent')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(employee_id, attendance_date)
);
CREATE INDEX IF NOT EXISTS idx_hr_attendance_biz ON employee_attendance(business_id, attendance_date);

CREATE TABLE IF NOT EXISTS employee_shift_schedules (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  shift_date TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_hr_schedules_biz ON employee_shift_schedules(business_id, shift_date, employee_id);

CREATE TABLE IF NOT EXISTS employee_leave_requests (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  leave_type TEXT NOT NULL DEFAULT 'annual' CHECK(leave_type IN ('annual','sick','casual','maternity','paternity','unpaid','other')),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  review_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_hr_leave_biz ON employee_leave_requests(business_id, status, created_at);

CREATE TABLE IF NOT EXISTS employee_disciplinary_records (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  severity TEXT NOT NULL DEFAULT 'verbal' CHECK(severity IN ('verbal','written','final_warning','suspension')),
  summary TEXT NOT NULL,
  action_taken TEXT NOT NULL DEFAULT '',
  recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  is_confidential INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_hr_disc_biz ON employee_disciplinary_records(business_id, employee_id);

CREATE TABLE IF NOT EXISTS payroll_runs (
  id TEXT PRIMARY KEY,
  payroll_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
  period_label TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  jurisdiction_label TEXT NOT NULL DEFAULT 'Nigeria PAYE / Standard',
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved','paid')),
  total_gross REAL NOT NULL DEFAULT 0,
  total_tax REAL NOT NULL DEFAULT 0,
  total_deductions REAL NOT NULL DEFAULT 0,
  total_net REAL NOT NULL DEFAULT 0,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_runs_biz ON payroll_runs(business_id, created_at);

CREATE TABLE IF NOT EXISTS payroll_items (
  id TEXT PRIMARY KEY,
  payroll_run_id TEXT NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  base_pay REAL NOT NULL DEFAULT 0,
  allowances REAL NOT NULL DEFAULT 0,
  deductions REAL NOT NULL DEFAULT 0,
  tax_withheld REAL NOT NULL DEFAULT 0,
  net_pay REAL NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_items_run ON payroll_items(payroll_run_id);

CREATE TABLE IF NOT EXISTS housekeeping_tasks (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  assigned_to_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  task_type TEXT NOT NULL DEFAULT 'turnover' CHECK(task_type IN ('turnover','deep_clean','inspection','turndown')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_progress','completed','verified')),
  notes TEXT NOT NULL DEFAULT '',
  verified_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_housekeeping_biz ON housekeeping_tasks(business_id, status, room_id);

CREATE TABLE IF NOT EXISTS maintenance_requests (
  id TEXT PRIMARY KEY,
  ticket_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  asset_type TEXT NOT NULL DEFAULT 'general' CHECK(asset_type IN ('room','equipment','facility','general')),
  equipment_name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','critical')),
  urgency TEXT NOT NULL DEFAULT 'normal' CHECK(urgency IN ('low','normal','high','critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','resolved','closed')),
  approval_status TEXT NOT NULL DEFAULT 'pending_ceo_approval' CHECK(approval_status IN ('pending_ceo_approval','info_requested','approved','rejected','budget_revision_requested')),
  reported_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  assigned_to TEXT NOT NULL DEFAULT '',
  resolution_notes TEXT NOT NULL DEFAULT '',
  cost_estimate REAL NOT NULL DEFAULT 0,
  estimated_cost REAL NOT NULL DEFAULT 0,
  approved_budget REAL NOT NULL DEFAULT 0,
  actual_cost_spent REAL NOT NULL DEFAULT 0,
  vendor_name TEXT NOT NULL DEFAULT '',
  quotation_ref TEXT NOT NULL DEFAULT '',
  ceo_decision_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  ceo_decision_by_name TEXT NOT NULL DEFAULT '',
  ceo_decision_at TEXT,
  ceo_comments TEXT NOT NULL DEFAULT '',
  info_request_note TEXT NOT NULL DEFAULT '',
  info_response_note TEXT NOT NULL DEFAULT '',
  revised_budget_requested REAL,
  revised_budget_reason TEXT NOT NULL DEFAULT '',
  completion_notes TEXT NOT NULL DEFAULT '',
  started_at TEXT,
  completed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_maintenance_biz ON maintenance_requests(business_id, status, created_at);

CREATE TABLE IF NOT EXISTS maintenance_attachments (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  maintenance_request_id TEXT NOT NULL REFERENCES maintenance_requests(id) ON DELETE CASCADE,
  attachment_type TEXT NOT NULL DEFAULT 'photo' CHECK(attachment_type IN ('photo','video','document','quotation','invoice','receipt','completion_report')),
  file_name TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT '',
  file_size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_provider TEXT NOT NULL DEFAULT 'local_encrypted',
  storage_path TEXT NOT NULL DEFAULT '',
  url_or_key TEXT NOT NULL DEFAULT '',
  uploaded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  uploaded_by_name TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mnt_attachments_req ON maintenance_attachments(business_id, maintenance_request_id, created_at);

CREATE TABLE IF NOT EXISTS maintenance_expenses (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  maintenance_request_id TEXT NOT NULL REFERENCES maintenance_requests(id) ON DELETE CASCADE,
  expense_id TEXT REFERENCES expenses(id) ON DELETE SET NULL,
  description TEXT NOT NULL,
  vendor_name TEXT NOT NULL DEFAULT '',
  invoice_ref TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL CHECK(amount > 0),
  payment_method TEXT NOT NULL DEFAULT 'cash',
  expense_date TEXT NOT NULL DEFAULT '',
  receipt_attachment_id TEXT REFERENCES maintenance_attachments(id) ON DELETE SET NULL,
  recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  recorded_by_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mnt_expenses_req ON maintenance_expenses(business_id, maintenance_request_id, created_at);

CREATE TABLE IF NOT EXISTS maintenance_events (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  maintenance_request_id TEXT NOT NULL REFERENCES maintenance_requests(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  actor_role TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mnt_events_req ON maintenance_events(business_id, maintenance_request_id, created_at);

CREATE TABLE IF NOT EXISTS room_seasonal_rates (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  category_id TEXT REFERENCES room_categories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  multiplier REAL NOT NULL DEFAULT 1.0,
  fixed_override_price REAL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_room_seasonal_biz ON room_seasonal_rates(business_id, is_active, start_date, end_date);

CREATE TABLE IF NOT EXISTS platform_announcements (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info' CHECK(severity IN ('info','warning','maintenance')),
  audience TEXT NOT NULL DEFAULT 'all' CHECK(audience IN ('all','businesses','customers','riders')),
  is_active INTEGER NOT NULL DEFAULT 1,
  starts_at TEXT NOT NULL DEFAULT (datetime('now')),
  ends_at TEXT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  ticket_ref TEXT NOT NULL UNIQUE,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portal_origin TEXT NOT NULL DEFAULT 'business' CHECK(portal_origin IN ('customer','business','staff','rider')),
  category TEXT NOT NULL DEFAULT 'general',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
  severity TEXT NOT NULL DEFAULT 'medium' CHECK(severity IN ('low','medium','high','critical')),
  target_role_slug TEXT NOT NULL DEFAULT 'support_admin',
  subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','assigned','in_progress','waiting_user','waiting_business','waiting_internal_review','escalated','resolved','closed')),
  current_tier TEXT NOT NULL DEFAULT 'support_admin' CHECK(current_tier IN ('business','support_admin','super_admin','root_admin')),
  assigned_to_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  team_super_admin_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  sla_response_due_at TEXT,
  first_responded_at TEXT,
  sla_due_at TEXT,
  sla_warning_notified_at TEXT,
  sla_breach_notified_at TEXT,
  escalated_at TEXT,
  reopened_count INTEGER NOT NULL DEFAULT 0,
  last_reopened_at TEXT,
  resolved_at TEXT,
  resolved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  closed_at TEXT,
  closed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  incident_classification TEXT NOT NULL DEFAULT 'standard' CHECK(incident_classification IN ('standard','operational','billing_dispute','technical_incident','fraud_suspected','security_incident','platform_risk','emergency_override')),
  is_emergency INTEGER NOT NULL DEFAULT 0 CHECK(is_emergency IN (0, 1)),
  bypass_subscription_restrictions INTEGER NOT NULL DEFAULT 0 CHECK(bypass_subscription_restrictions IN (0, 1)),
  client_tx_id TEXT,
  resolution_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_support_tickets_biz ON support_tickets(business_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_support_tickets_user ON support_tickets(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_support_tickets_tier_assigned ON support_tickets(current_tier, assigned_to_user_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_sla ON support_tickets(status, sla_due_at, sla_response_due_at);
CREATE INDEX IF NOT EXISTS idx_support_tickets_role_route ON support_tickets(target_role_slug, status, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_support_tickets_user_client_tx ON support_tickets(user_id, client_tx_id) WHERE client_tx_id IS NOT NULL AND client_tx_id != '';

CREATE TABLE IF NOT EXISTS support_ticket_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  sender_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  sender_name TEXT NOT NULL,
  sender_role TEXT NOT NULL,
  message TEXT NOT NULL,
  attachment_url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_support_msgs_ticket ON support_ticket_messages(ticket_id, created_at);

CREATE TABLE IF NOT EXISTS knowledge_base_articles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  summary TEXT NOT NULL,
  body_markdown TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT 'all' CHECK(audience IN ('all','business','customer','rider')),
  is_published INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO knowledge_base_articles (id, slug, title, category, summary, body_markdown, audience, is_published)
VALUES
  ('kb_onboarding_guide', 'getting-started-business-setup', 'Getting Started: Branches, Departments, Menu & Payments', 'Onboarding', 'Step-by-step setup guide for hotels, restaurants, bars and lounges on HOSPITALITY OS.', '1. Complete your business profile and branch operating hours.\n2. Configure Kitchen, Bar, Reception, and Delivery departments along with response SLAs.\n3. Add meals and drinks from the Smart Menu Catalogue and set 7-day weekly schedules.\n4. Connect your own Paystack keys and verified bank account in Payment Settings.\n5. Create individual staff accounts and assign strict role permissions.', 'business', 1),
  ('kb_order_eta_faq', 'managing-department-orders-and-eta', 'Managing Incoming Orders, Preparation ETAs & Escalations', 'Operations', 'How Kitchen and Bar staff accept, reject or request more time cleanly without losing sales.', 'Every incoming customer or QR order starts in RECEIVED state.\n- Click ACCEPT ORDER and confirm your preparation minutes.\n- Need extra time? Click + More Time with a brief reason to automatically update the customer timeline and notification log.\n- Only reject orders with a clear reason so inventory and folios stay reconciled.', 'business', 1),
  ('kb_rider_gps_privacy', 'rider-dispatch-and-live-gps-privacy', 'Hybrid Rider Dispatch & Live GPS Tracking Privacy Rules', 'Delivery', 'Understanding in-house vs external pool riders, browser GPS limits, and customer contact masking.', 'Live GPS runs strictly while you have an active delivery accepted and the browser/PWA tab remains active. Tracking halts automatically once marked Delivered or Cancelled, and customer phone numbers and full street addresses are masked in completed history.', 'rider', 1),
  ('kb_customer_tracking_faq', 'tracking-orders-and-room-bookings', 'Tracking Your Food Orders, Deliveries & Hotel Bookings', 'Customers', 'How to check live kitchen status, delivery ETA, and hotel check-in details.', 'Open My Orders in the Customer Portal for real-time stage progress, prep estimates, and live map links when a rider is on the way. For Room Service, select an active confirmed or checked-in room reservation.', 'customer', 1);

CREATE TABLE IF NOT EXISTS trial_claims (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE,
  owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  owner_email_canonical TEXT NOT NULL DEFAULT '',
  owner_phone_normalized TEXT NOT NULL DEFAULT '',
  business_fingerprint TEXT NOT NULL DEFAULT '',
  review_status TEXT NOT NULL DEFAULT 'clear' CHECK(review_status IN ('clear', 'flagged_duplicate', 'approved', 'rejected')),
  review_notes TEXT NOT NULL DEFAULT '',
  claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_trial_claims_email ON trial_claims(owner_email_canonical);
CREATE INDEX IF NOT EXISTS idx_trial_claims_phone ON trial_claims(owner_phone_normalized);
CREATE INDEX IF NOT EXISTS idx_trial_claims_fp ON trial_claims(business_fingerprint);
CREATE INDEX IF NOT EXISTS idx_businesses_trial_review ON businesses(trial_review_status, trial_ends_at);

CREATE TABLE IF NOT EXISTS employee_invitations (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  delegated_branches_json TEXT NOT NULL DEFAULT '[]',
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  permissions_json TEXT NOT NULL DEFAULT '[]',
  permission_overrides_json TEXT NOT NULL DEFAULT '{"grants":[],"revokes":[]}',
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'accepted', 'revoked', 'expired')),
  invited_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  invited_by_name TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TEXT,
  revoked_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_employee_invitations_biz ON employee_invitations(business_id, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_invitations_active_email ON employee_invitations(business_id, LOWER(email)) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS ownership_transfers (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  to_employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending_acceptance' CHECK(status IN ('pending_acceptance', 'completed', 'cancelled', 'expired', 'locked')),
  reason TEXT NOT NULL DEFAULT '',
  verification_method TEXT NOT NULL DEFAULT 'password_and_otp',
  initiated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  accepted_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  token_hash TEXT NOT NULL DEFAULT '',
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  cancelled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ownership_transfers_biz ON ownership_transfers(business_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ownership_transfers_pending ON ownership_transfers(business_id) WHERE status = 'pending_acceptance';

CREATE TABLE IF NOT EXISTS security_logs (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  employee_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  officer_name TEXT NOT NULL DEFAULT '',
  log_type TEXT NOT NULL DEFAULT 'gate_entry' CHECK(log_type IN ('gate_entry', 'visitor_check', 'patrol', 'incident', 'handover')),
  severity TEXT NOT NULL DEFAULT 'low' CHECK(severity IN ('low', 'medium', 'high', 'critical')),
  subject_name TEXT NOT NULL DEFAULT '',
  reference_code TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'resolved')),
  resolved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_security_logs_biz_branch ON security_logs(business_id, branch_id, created_at);

CREATE TABLE IF NOT EXISTS platform_roles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  hierarchy_level INTEGER NOT NULL CHECK (hierarchy_level IN (1, 2, 3)),
  permissions_json TEXT NOT NULL DEFAULT '[]',
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_roles_single_root ON platform_roles(hierarchy_level) WHERE hierarchy_level = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_roles_single_super_rank ON platform_roles(hierarchy_level) WHERE hierarchy_level = 2;
CREATE INDEX IF NOT EXISTS idx_platform_roles_level_active ON platform_roles(hierarchy_level, is_active);

INSERT OR IGNORE INTO platform_roles (id, slug, name, description, hierarchy_level, permissions_json, is_system, is_active)
VALUES
  ('role_root_admin', 'root_admin', 'Root Admin', 'Level 1 Platform Owner with ultimate governance, Super Admin management, permanent deletion approval, and system override authority.', 1, '["business.view","business.verify","business.restrict","business.suspend","business.activate","business.archive","business.delete.request","business.delete.approve","business.support_access","subscription.view","subscription.manage","billing.view","billing.manage","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","support.kb.manage","staff.view","staff.invite","staff.manage","staff.transfer","staff.sessions.revoke","admin.create","admin.manage","roles.manage","audit.view","fraud.flag","fraud.investigate","platform.settings.manage","platform.health.view","platform.emails.view","platform.emails.manage","analytics.view","finance.reconcile","monitoring.manage","compliance.manage","root.override"]', 1, 1),
  ('role_super_admin', 'super_admin', 'Super Admin', 'Level 2 Senior Platform Administrator managing platform operations and subordinate Level 3 specialist teams.', 2, '["business.view","business.verify","business.restrict","business.suspend","business.activate","business.archive","business.delete.request","business.support_access","subscription.view","subscription.manage","billing.view","billing.manage","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","support.kb.manage","staff.view","staff.invite","staff.manage","staff.sessions.revoke","roles.manage","audit.view","fraud.flag","fraud.investigate","platform.settings.manage","platform.health.view","platform.emails.view","platform.emails.manage","analytics.view","finance.reconcile","monitoring.manage","compliance.manage"]', 1, 1),
  ('role_support_admin', 'support_admin', 'Support Admin', 'Level 3 Specialist handling business complaints, account issues, and routine customer and business support.', 3, '["business.view","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate"]', 1, 1),
  ('role_operations_admin', 'operations_admin', 'Operations Admin', 'Level 3 Specialist handling business onboarding, verification reviews, compliance cases, and operational quality checks.', 3, '["business.view","business.verify","business.support_access","compliance.manage","analytics.view","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate"]', 1, 1),
  ('role_billing_admin', 'billing_admin', 'Billing Admin', 'Level 3 Specialist handling subscription inquiries, invoices, refunds, and financial reconciliation workflows.', 3, '["business.view","subscription.view","billing.view","finance.reconcile","analytics.view","support.ticket.view","support.ticket.resolve","support.ticket.escalate"]', 1, 1),
  ('role_technical_support', 'technical_support', 'Technical Support', 'Level 3 Specialist handling technical troubleshooting, platform health monitoring, incidents, and technical escalations.', 3, '["business.view","business.support_access","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","platform.health.view","monitoring.manage"]', 1, 1);

CREATE TABLE IF NOT EXISTS platform_staff_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES platform_roles(id) ON DELETE RESTRICT,
  department TEXT NOT NULL DEFAULT 'Support',
  job_title TEXT NOT NULL DEFAULT '',
  supervisor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  managing_super_admin_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  account_status TEXT NOT NULL DEFAULT 'active' CHECK (account_status IN ('invited', 'active', 'suspended', 'deactivated')),
  employment_status TEXT NOT NULL DEFAULT 'active' CHECK (employment_status IN ('active', 'on_leave', 'suspended', 'terminated')),
  invitation_status TEXT NOT NULL DEFAULT 'accepted' CHECK (invitation_status IN ('not_invited', 'pending', 'accepted', 'revoked', 'expired')),
  custom_permissions_json TEXT NOT NULL DEFAULT '{"grants":[],"revokes":[]}',
  assigned_business_ids_json TEXT NOT NULL DEFAULT '[]',
  assigned_branch_ids_json TEXT NOT NULL DEFAULT '[]',
  can_manage_cross_team INTEGER NOT NULL DEFAULT 0 CHECK (can_manage_cross_team IN (0, 1)),
  mfa_enforced INTEGER NOT NULL DEFAULT 1 CHECK (mfa_enforced IN (0, 1)),
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  activated_at TEXT,
  last_login_at TEXT,
  suspended_at TEXT,
  suspended_reason TEXT NOT NULL DEFAULT '',
  deactivated_at TEXT,
  deactivated_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_platform_staff_role ON platform_staff_profiles(role_id, account_status);
CREATE INDEX IF NOT EXISTS idx_platform_staff_super_admin ON platform_staff_profiles(managing_super_admin_id, account_status);
CREATE INDEX IF NOT EXISTS idx_platform_staff_supervisor ON platform_staff_profiles(supervisor_user_id);

CREATE TABLE IF NOT EXISTS platform_mfa_credentials (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  totp_secret_encrypted TEXT NOT NULL DEFAULT '',
  totp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (totp_enabled IN (0, 1)),
  totp_enrolled_at TEXT,
  totp_verified_at TEXT,
  last_totp_step INTEGER,
  recovery_codes_hash_json TEXT NOT NULL DEFAULT '[]',
  recovery_codes_remaining INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS platform_staff_invitations (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  role_id TEXT NOT NULL REFERENCES platform_roles(id) ON DELETE RESTRICT,
  department TEXT NOT NULL DEFAULT 'Support',
  job_title TEXT NOT NULL DEFAULT '',
  supervisor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  managing_super_admin_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  custom_permissions_json TEXT NOT NULL DEFAULT '{"grants":[],"revokes":[]}',
  assigned_business_ids_json TEXT NOT NULL DEFAULT '[]',
  assigned_branch_ids_json TEXT NOT NULL DEFAULT '[]',
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  invited_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  invited_by_name TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TEXT,
  revoked_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_staff_invites_active_email ON platform_staff_invitations(LOWER(email)) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_platform_staff_invites_status ON platform_staff_invitations(status, created_at DESC);

CREATE TABLE IF NOT EXISTS platform_staff_team_transfers (
  id TEXT PRIMARY KEY,
  staff_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_super_admin_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  to_super_admin_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  from_supervisor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  to_supervisor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL DEFAULT '',
  transferred_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_platform_team_transfers_staff ON platform_staff_team_transfers(staff_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS business_restrictions (
  business_id TEXT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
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
  updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS support_ticket_escalations (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  from_tier TEXT NOT NULL CHECK (from_tier IN ('business', 'support_admin', 'super_admin', 'root_admin')),
  to_tier TEXT NOT NULL CHECK (to_tier IN ('business', 'support_admin', 'super_admin', 'root_admin')),
  escalated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  target_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  investigation_notes TEXT NOT NULL DEFAULT '',
  actions_taken TEXT NOT NULL DEFAULT '',
  recommended_action TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  decision_status TEXT NOT NULL DEFAULT 'pending' CHECK (decision_status IN ('pending', 'returned', 'approved', 'rejected', 'overridden')),
  decision_notes TEXT NOT NULL DEFAULT '',
  decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ticket_escalations_ticket ON support_ticket_escalations(ticket_id, created_at DESC);

CREATE TABLE IF NOT EXISTS support_ticket_internal_notes (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  author_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT '',
  author_role TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ticket_internal_notes_ticket ON support_ticket_internal_notes(ticket_id, created_at ASC);

CREATE TABLE IF NOT EXISTS support_ticket_attachments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES support_ticket_messages(id) ON DELETE SET NULL,
  uploaded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  file_size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_path TEXT NOT NULL,
  storage_provider TEXT NOT NULL DEFAULT 'local_encrypted',
  visibility TEXT NOT NULL DEFAULT 'ticket_parties' CHECK (visibility IN ('ticket_parties', 'internal_only')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ticket_attachments_ticket ON support_ticket_attachments(ticket_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_ticket_attachments_biz ON support_ticket_attachments(business_id, ticket_id);

CREATE TABLE IF NOT EXISTS business_risk_assessments (
  business_id TEXT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  risk_level TEXT NOT NULL DEFAULT 'normal' CHECK (risk_level IN ('normal', 'under_review', 'elevated_risk', 'high_risk', 'critical')),
  summary TEXT NOT NULL DEFAULT '',
  next_review_date TEXT,
  last_assessed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  last_assessed_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS business_compliance_cases (
  id TEXT PRIMARY KEY,
  case_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  ticket_id TEXT REFERENCES support_tickets(id) ON DELETE SET NULL,
  flag_category TEXT NOT NULL,
  risk_level TEXT NOT NULL DEFAULT 'under_review' CHECK (risk_level IN ('normal', 'under_review', 'elevated_risk', 'high_risk', 'critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'escalated_to_root', 'cleared', 'restricted', 'closed')),
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  findings TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',
  review_due_date TEXT,
  opened_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  assigned_to_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_compliance_cases_biz ON business_compliance_cases(business_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS support_access_grants (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE RESTRICT,
  staff_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  access_scope TEXT NOT NULL DEFAULT 'read_diagnostics' CHECK (access_scope IN ('read_diagnostics', 'config_support')),
  allow_sensitive_docs INTEGER NOT NULL DEFAULT 0 CHECK (allow_sensitive_docs IN (0, 1)),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  owner_notified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_support_access_active ON support_access_grants(staff_user_id, business_id, status, expires_at);

CREATE TABLE IF NOT EXISTS business_deletion_requests (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE RESTRICT,
  requested_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  dependency_summary_json TEXT NOT NULL DEFAULT '{}',
  has_blocking_records INTEGER NOT NULL DEFAULT 1 CHECK (has_blocking_records IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending_root_approval' CHECK (status IN ('pending_root_approval', 'approved', 'rejected', 'blocked_by_retention', 'completed')),
  reviewed_by_root_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  decision_reason TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_business_deletion_requests_biz ON business_deletion_requests(business_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS support_ticket_events (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE RESTRICT,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  actor_role TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'ticket_parties' CHECK (visibility IN ('ticket_parties', 'internal_only')),
  from_status TEXT NOT NULL DEFAULT '',
  to_status TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ticket_events_ticket_created ON support_ticket_events(ticket_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_ticket_events_biz_vis ON support_ticket_events(business_id, visibility, created_at DESC);

CREATE TABLE IF NOT EXISTS support_sla_policies (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  first_response_minutes INTEGER NOT NULL CHECK (first_response_minutes >= 5),
  resolution_minutes INTEGER NOT NULL CHECK (resolution_minutes >= 15),
  warning_threshold_pct INTEGER NOT NULL DEFAULT 75 CHECK (warning_threshold_pct BETWEEN 50 AND 95),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (category, severity)
);

CREATE TABLE IF NOT EXISTS business_verification_documents (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  document_type TEXT NOT NULL CHECK(document_type IN ('cac_certificate', 'tin_certificate', 'director_id', 'address_proof', 'operating_licence', 'other')),
  document_title TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  file_size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_provider TEXT NOT NULL DEFAULT 'local_encrypted',
  storage_key TEXT NOT NULL,
  sha256_digest TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted', 'under_review', 'approved', 'rejected', 'info_requested')),
  reviewer_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewer_notes TEXT NOT NULL DEFAULT '',
  uploaded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_biz_verif_docs_biz ON business_verification_documents(business_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS business_verification_history (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL,
  action TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  checklist_json TEXT NOT NULL DEFAULT '{}',
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_biz_verif_hist_biz ON business_verification_history(business_id, created_at DESC);

CREATE TABLE IF NOT EXISTS subscription_refund_requests (
  id TEXT PRIMARY KEY,
  refund_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  invoice_id TEXT NOT NULL REFERENCES subscription_invoices(id) ON DELETE CASCADE,
  payment_id TEXT NOT NULL REFERENCES subscription_payments(id) ON DELETE CASCADE,
  requested_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  requested_by_name TEXT NOT NULL DEFAULT '',
  reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by_name TEXT NOT NULL DEFAULT '',
  refund_amount REAL NOT NULL CHECK(refund_amount > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  reason TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  provider_refund_ref TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK(status IN ('pending_review', 'approved', 'processing', 'completed', 'rejected', 'failed')),
  provider_response_json TEXT NOT NULL DEFAULT '{}',
  revoke_licence INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sub_refund_requests_biz ON subscription_refund_requests(business_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS gnv_reconciliation_records (
  id TEXT PRIMARY KEY,
  reconciliation_ref TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL DEFAULT 'platform_subscription',
  business_id TEXT REFERENCES businesses(id) ON DELETE SET NULL,
  invoice_id TEXT REFERENCES subscription_invoices(id) ON DELETE SET NULL,
  payment_id TEXT REFERENCES subscription_payments(id) ON DELETE SET NULL,
  webhook_event_id TEXT REFERENCES payment_webhook_events(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT '',
  provider_ref TEXT NOT NULL DEFAULT '',
  expected_amount REAL NOT NULL DEFAULT 0,
  confirmed_amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  discrepancy_type TEXT NOT NULL CHECK(discrepancy_type IN ('matched', 'missing_internal', 'missing_provider', 'amount_mismatch', 'duplicate_webhook', 'status_mismatch', 'manual_adjustment')),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'resolved', 'ignored')),
  resolution_notes TEXT NOT NULL DEFAULT '',
  reconciled_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reconciled_by_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_gnv_recon_status ON gnv_reconciliation_records(status, discrepancy_type, created_at DESC);

CREATE TABLE IF NOT EXISTS platform_health_snapshots (
  id TEXT PRIMARY KEY,
  verdict TEXT NOT NULL CHECK(verdict IN ('healthy', 'degraded', 'critical')),
  db_latency_ms INTEGER NOT NULL DEFAULT 0,
  db_ok INTEGER NOT NULL DEFAULT 1,
  storage_ok INTEGER NOT NULL DEFAULT 1,
  email_queue_failed INTEGER NOT NULL DEFAULT 0,
  webhook_failed_24h INTEGER NOT NULL DEFAULT 0,
  cron_overdue INTEGER NOT NULL DEFAULT 0,
  details_json TEXT NOT NULL DEFAULT '{}',
  recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_platform_health_snap_created ON platform_health_snapshots(created_at DESC);

CREATE TABLE IF NOT EXISTS platform_incidents (
  id TEXT PRIMARY KEY,
  incident_ref TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL CHECK(category IN ('database', 'storage', 'email', 'webhook', 'cron', 'security', 'auth', 'api', 'billing')),
  severity TEXT NOT NULL DEFAULT 'sev3_medium' CHECK(severity IN ('sev4_low', 'sev3_medium', 'sev2_high', 'sev1_critical')),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  affected_subsystems_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'investigating', 'identified', 'monitoring', 'resolved')),
  assigned_team TEXT NOT NULL DEFAULT 'technical_support',
  assigned_to_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  opened_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolution_summary TEXT NOT NULL DEFAULT '',
  detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_platform_incidents_status ON platform_incidents(status, severity, detected_at DESC);

CREATE TABLE IF NOT EXISTS platform_incident_events (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES platform_incidents(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_platform_incident_events_inc ON platform_incident_events(incident_id, created_at ASC);

CREATE TABLE IF NOT EXISTS platform_alerts (
  id TEXT PRIMARY KEY,
  alert_ref TEXT NOT NULL UNIQUE,
  alert_domain TEXT NOT NULL CHECK(alert_domain IN ('security', 'operational')),
  alert_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium' CHECK(severity IN ('low', 'medium', 'high', 'critical')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  source_entity_type TEXT NOT NULL DEFAULT '',
  source_entity_id TEXT NOT NULL DEFAULT '',
  business_id TEXT REFERENCES businesses(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'acknowledged', 'resolved', 'dismissed')),
  acknowledged_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolution_notes TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_platform_alerts_status ON platform_alerts(alert_domain, status, severity, detected_at DESC);

CREATE TABLE IF NOT EXISTS damaged_goods_reports (
  id TEXT PRIMARY KEY,
  report_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  product_name TEXT NOT NULL,
  product_category TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT 'pcs',
  quantity_damaged REAL NOT NULL CHECK(quantity_damaged > 0),
  original_qty REAL NOT NULL DEFAULT 0,
  adjusted_qty REAL,
  damage_reason TEXT NOT NULL CHECK(damage_reason IN ('damaged', 'expired', 'broken', 'contaminated', 'spoiled', 'wastage')),
  description TEXT NOT NULL DEFAULT '',
  photo_urls_json TEXT NOT NULL DEFAULT '[]',
  reported_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reported_by_name TEXT NOT NULL,
  report_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
  reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by_name TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  approval_comment TEXT NOT NULL DEFAULT '',
  stock_movement_id TEXT REFERENCES stock_movements(id) ON DELETE SET NULL,
  client_tx_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_damaged_goods_biz_status ON damaged_goods_reports(business_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_damaged_goods_biz_branch ON damaged_goods_reports(business_id, branch_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_damaged_goods_biz_dept ON damaged_goods_reports(business_id, department_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_damaged_goods_client_tx_unique ON damaged_goods_reports(business_id, client_tx_id) WHERE client_tx_id IS NOT NULL AND client_tx_id != '';

CREATE TABLE IF NOT EXISTS cron_job_executions (
  id TEXT PRIMARY KEY,
  job_key TEXT NOT NULL,
  job_label TEXT NOT NULL DEFAULT '',
  schedule_expr TEXT NOT NULL DEFAULT '',
  trigger_source TEXT NOT NULL DEFAULT 'scheduled' CHECK(trigger_source IN ('scheduled', 'manual')),
  status TEXT NOT NULL CHECK(status IN ('running', 'succeeded', 'partial_failure', 'failed', 'skipped_locked')),
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  items_processed INTEGER NOT NULL DEFAULT 0,
  items_failed INTEGER NOT NULL DEFAULT 0,
  tenants_affected INTEGER NOT NULL DEFAULT 0,
  error_message TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  next_scheduled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cron_exec_key_started ON cron_job_executions(job_key, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_cron_exec_status_started ON cron_job_executions(status, started_at DESC);

CREATE TABLE IF NOT EXISTS ceo_birthday_profiles (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date_of_birth TEXT NOT NULL DEFAULT '',
  birthday_greetings_enabled INTEGER NOT NULL DEFAULT 1 CHECK(birthday_greetings_enabled IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, user_id),
  UNIQUE(user_id)
);
CREATE INDEX IF NOT EXISTS idx_ceo_birthday_profiles_dob_enabled
  ON ceo_birthday_profiles(birthday_greetings_enabled, date_of_birth)
  WHERE date_of_birth != '' AND birthday_greetings_enabled = 1;

CREATE TABLE IF NOT EXISTS ceo_birthday_greetings (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  celebration_year INTEGER NOT NULL,
  celebration_date TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  recipient_name TEXT NOT NULL DEFAULT '',
  business_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'processing' CHECK(status IN ('processing', 'sent', 'retrying', 'failed', 'skipped')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at TEXT,
  lease_token TEXT NOT NULL DEFAULT '',
  lease_expires_at TEXT,
  provider TEXT NOT NULL DEFAULT '',
  provider_message_id TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  scheduled_for_lagos_at TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, user_id, celebration_year)
);
CREATE INDEX IF NOT EXISTS idx_ceo_birthday_greetings_year_status ON ceo_birthday_greetings(celebration_year, status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_ceo_birthday_greetings_biz_year ON ceo_birthday_greetings(business_id, celebration_year);
`;
