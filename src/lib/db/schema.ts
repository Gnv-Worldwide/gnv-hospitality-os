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
  status TEXT NOT NULL DEFAULT 'active',
  suspension_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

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
  timezone TEXT NOT NULL DEFAULT 'Africa/Lagos',
  closing_time TEXT NOT NULL DEFAULT '00:00',
  is_primary INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, code)
);
CREATE INDEX IF NOT EXISTS idx_branches_business ON branches(business_id);
CREATE INDEX IF NOT EXISTS idx_branches_location ON branches(city, state, country);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  phone TEXT DEFAULT '',
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  portal_type TEXT NOT NULL CHECK(portal_type IN ('customer', 'staff', 'ceo', 'platform_admin')),
  platform_role TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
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
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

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
  date_of_birth TEXT DEFAULT '',
  preferences_json TEXT NOT NULL DEFAULT '{}',
  consent_marketing INTEGER NOT NULL DEFAULT 0,
  loyalty_points INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);
CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone_normalized, business_id);

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  description TEXT DEFAULT '',
  custodian_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_departments_business ON departments(business_id, branch_id);

CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  role TEXT NOT NULL,
  employee_code TEXT NOT NULL,
  permissions_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended', 'terminated')),
  hired_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, employee_code)
);
CREATE INDEX IF NOT EXISTS idx_employees_business ON employees(business_id, department_id);

CREATE TABLE IF NOT EXISTS tables (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  base_price REAL NOT NULL,
  max_occupancy INTEGER NOT NULL DEFAULT 2,
  amenities_json TEXT NOT NULL DEFAULT '[]',
  image_url TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES room_categories(id) ON DELETE RESTRICT,
  room_number TEXT NOT NULL,
  floor TEXT DEFAULT '1',
  price_per_night REAL NOT NULL,
  description TEXT DEFAULT '',
  images_json TEXT NOT NULL DEFAULT '[]',
  qr_token TEXT,
  status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available', 'occupied', 'reserved', 'maintenance')),
  is_active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(branch_id, room_number)
);
CREATE INDEX IF NOT EXISTS idx_rooms_business ON rooms(business_id, branch_id, status);

CREATE TABLE IF NOT EXISTS reservations (
  id TEXT PRIMARY KEY,
  booking_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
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
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT DEFAULT 'Walk-in Guest',
  order_type TEXT NOT NULL DEFAULT 'dine_in' CHECK(order_type IN ('dine_in', 'takeaway', 'delivery', 'room_service', 'service')),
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
  total_amount REAL NOT NULL DEFAULT 0,
  amount_paid REAL NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid', 'partial', 'paid', 'refunded')),
  payment_choice TEXT DEFAULT '',
  gateway_ref TEXT DEFAULT '',
  gateway_provider TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received', 'accepted', 'preparing', 'ready', 'served', 'completed', 'cancelled')),
  fulfillment_stage TEXT DEFAULT '',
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received', 'accepted', 'preparing', 'ready', 'served', 'completed', 'cancelled')),
  subtotal REAL NOT NULL DEFAULT 0,
  handled_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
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
  is_complimentary INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  payment_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  amount REAL NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'cash',
  expense_date TEXT NOT NULL,
  recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  cashier_session_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS daily_closing_reports (
  id TEXT PRIMARY KEY,
  report_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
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
  plan_name TEXT NOT NULL DEFAULT 'Standard Hospitality SaaS',
  billing_period TEXT NOT NULL DEFAULT 'monthly',
  amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL DEFAULT 'paid' CHECK(status IN ('pending', 'paid', 'failed')),
  payment_ref TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS cashier_sessions (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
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
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  folio_id TEXT NOT NULL REFERENCES customer_folios(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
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
  annual_price REAL NOT NULL DEFAULT 0,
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
`;
