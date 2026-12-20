-- HOSPITALITY OS — Smart Menu, Food Catalogue, Weekly Scheduler, Inventory Policy & White-Label QR (004)
-- Incremental & safe: preserves all existing businesses, products, orders, bookings & payment settings.

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS inventory_deduction_stage TEXT NOT NULL DEFAULT 'received';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS menu_publish_time TEXT NOT NULL DEFAULT '06:00';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS allow_alcohol INTEGER NOT NULL DEFAULT 1;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS menu_mode TEXT NOT NULL DEFAULT 'shared';

ALTER TABLE business_profiles ADD COLUMN IF NOT EXISTS brand_primary_color TEXT NOT NULL DEFAULT '#0284c7';
ALTER TABLE business_profiles ADD COLUMN IF NOT EXISTS brand_accent_color TEXT NOT NULL DEFAULT '#10b981';
ALTER TABLE business_profiles ADD COLUMN IF NOT EXISTS custom_domain TEXT NOT NULL DEFAULT '';
ALTER TABLE business_profiles ADD COLUMN IF NOT EXISTS social_links_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE business_profiles ADD COLUMN IF NOT EXISTS show_powered_by_footer INTEGER NOT NULL DEFAULT 1;
ALTER TABLE business_profiles ADD COLUMN IF NOT EXISTS ordering_preferences_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE products ADD COLUMN IF NOT EXISTS global_catalogue_id TEXT DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS is_menu_scheduled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS prep_time_minutes INTEGER NOT NULL DEFAULT 20;
ALTER TABLE products ADD COLUMN IF NOT EXISTS daily_stock_limit DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS sold_out_manual INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS sold_out_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS availability_updated_by TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS availability_updated_at TIMESTAMPTZ;
ALTER TABLE products ADD COLUMN IF NOT EXISTS is_alcoholic INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS country_of_origin TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS preparation_method TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS meat_fish_type TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS ingredients_tags_json TEXT NOT NULL DEFAULT '[]';

ALTER TABLE order_items ADD COLUMN IF NOT EXISTS inventory_deducted INTEGER NOT NULL DEFAULT 1;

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
  suggested_price DOUBLE PRECISION NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_meal_periods_biz ON meal_periods(business_id, branch_id);

CREATE TABLE IF NOT EXISTS menu_schedules (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT REFERENCES branches(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  day_of_week INTEGER NOT NULL CHECK(day_of_week BETWEEN 0 AND 6),
  meal_period_key TEXT NOT NULL DEFAULT 'all_day',
  daily_qty_cap DOUBLE PRECISION NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_special_overrides_biz ON special_menu_overrides(business_id, override_date, is_active);

CREATE TABLE IF NOT EXISTS special_menu_override_items (
  id TEXT PRIMARY KEY,
  override_id TEXT NOT NULL REFERENCES special_menu_overrides(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  special_price DOUBLE PRECISION,
  meal_period_key TEXT NOT NULL DEFAULT 'all_day',
  daily_qty_cap DOUBLE PRECISION NOT NULL DEFAULT 0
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
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(business_id, branch_id, local_date)
);

-- Enable Row-Level Security on Smart Menu tables
ALTER TABLE meal_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE special_menu_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE special_menu_override_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_publish_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_meal_periods ON meal_periods;
CREATE POLICY tenant_isolation_meal_periods ON meal_periods
  USING (current_setting('app.current_business_id', true) IS NULL OR business_id = current_setting('app.current_business_id', true));

DROP POLICY IF EXISTS tenant_isolation_menu_schedules ON menu_schedules;
CREATE POLICY tenant_isolation_menu_schedules ON menu_schedules
  USING (current_setting('app.current_business_id', true) IS NULL OR business_id = current_setting('app.current_business_id', true));

DROP POLICY IF EXISTS tenant_isolation_special_overrides ON special_menu_overrides;
CREATE POLICY tenant_isolation_special_overrides ON special_menu_overrides
  USING (current_setting('app.current_business_id', true) IS NULL OR business_id = current_setting('app.current_business_id', true));

DROP POLICY IF EXISTS tenant_isolation_special_override_items ON special_menu_override_items;
CREATE POLICY tenant_isolation_special_override_items ON special_menu_override_items
  USING (current_setting('app.current_business_id', true) IS NULL OR business_id = current_setting('app.current_business_id', true));

DROP POLICY IF EXISTS tenant_isolation_menu_publish_logs ON menu_publish_logs;
CREATE POLICY tenant_isolation_menu_publish_logs ON menu_publish_logs
  USING (current_setting('app.current_business_id', true) IS NULL OR business_id = current_setting('app.current_business_id', true));
