-- Migration 013: Financial Controls, Procurement Invoices/GRNs, HR/Attendance/Leave/Payroll,
-- Hotel Housekeeping/Maintenance/Seasonal Rates, Marketplace Verification, Support Centre & Knowledge Base

-- 1. Phase 2: Expense receipts, approvals, recurring expenses
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS receipt_url TEXT NOT NULL DEFAULT '';
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'approved' CHECK(status IN ('pending_approval','approved','rejected'));
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS rejection_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS is_recurring INTEGER NOT NULL DEFAULT 0;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS recurrence_interval TEXT NOT NULL DEFAULT '';
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS next_due_date TEXT NOT NULL DEFAULT '';

-- 2. Phase 3: Inventory reorder/location & Procurement workflows
ALTER TABLE products ADD COLUMN IF NOT EXISTS reorder_level DOUBLE PRECISION NOT NULL DEFAULT 10;
ALTER TABLE products ADD COLUMN IF NOT EXISTS location_label TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS purchase_requests (
  id TEXT PRIMARY KEY,
  request_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  requested_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  items_json TEXT NOT NULL DEFAULT '[]',
  estimated_total DOUBLE PRECISION NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','ordered')),
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  rejection_reason TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_purchase_requests_biz ON purchase_requests(business_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS supplier_invoices (
  id TEXT PRIMARY KEY,
  invoice_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  purchase_order_id TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
  grn_number TEXT NOT NULL DEFAULT '',
  subtotal DOUBLE PRECISION NOT NULL DEFAULT 0,
  tax_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  total_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  amount_paid DOUBLE PRECISION NOT NULL DEFAULT 0,
  balance_due DOUBLE PRECISION NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'unpaid' CHECK(status IN ('unpaid','partial','paid','disputed')),
  due_date TEXT NOT NULL DEFAULT '',
  receipt_url TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_supplier_invoices_biz ON supplier_invoices(business_id, supplier_id, status);

CREATE TABLE IF NOT EXISTS supplier_payments (
  id TEXT PRIMARY KEY,
  payment_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  supplier_invoice_id TEXT NOT NULL REFERENCES supplier_invoices(id) ON DELETE CASCADE,
  amount DOUBLE PRECISION NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'bank_transfer',
  reference_note TEXT NOT NULL DEFAULT '',
  paid_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  dedupe_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_supplier_payments_biz ON supplier_payments(business_id, supplier_invoice_id);

-- 3. Phase 4: Human Resources, Attendance, Shift Scheduling, Leave, Disciplinary & Payroll
ALTER TABLE employees ADD COLUMN IF NOT EXISTS job_title TEXT NOT NULL DEFAULT '';
ALTER TABLE employees ADD COLUMN IF NOT EXISTS emergency_contact TEXT NOT NULL DEFAULT '';
ALTER TABLE employees ADD COLUMN IF NOT EXISTS employment_type TEXT NOT NULL DEFAULT 'full_time';
ALTER TABLE employees ADD COLUMN IF NOT EXISTS base_salary DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS pay_frequency TEXT NOT NULL DEFAULT 'monthly';
ALTER TABLE employees ADD COLUMN IF NOT EXISTS tax_rate_pct DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS default_allowance DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS default_deduction DOUBLE PRECISION NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS employee_attendance (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attendance_date TEXT NOT NULL,
  clock_in_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  clock_out_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'present' CHECK(status IN ('present','late','half_day','absent')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(employee_id, attendance_date)
);
CREATE INDEX IF NOT EXISTS idx_hr_attendance_biz ON employee_attendance(business_id, attendance_date DESC);

CREATE TABLE IF NOT EXISTS employee_shift_schedules (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  shift_date TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hr_leave_biz ON employee_leave_requests(business_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS employee_disciplinary_records (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  severity TEXT NOT NULL DEFAULT 'verbal' CHECK(severity IN ('verbal','written','final_warning','suspension')),
  summary TEXT NOT NULL,
  action_taken TEXT NOT NULL DEFAULT '',
  recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  is_confidential INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
  total_gross DOUBLE PRECISION NOT NULL DEFAULT 0,
  total_tax DOUBLE PRECISION NOT NULL DEFAULT 0,
  total_deductions DOUBLE PRECISION NOT NULL DEFAULT 0,
  total_net DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_runs_biz ON payroll_runs(business_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payroll_items (
  id TEXT PRIMARY KEY,
  payroll_run_id TEXT NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  base_pay DOUBLE PRECISION NOT NULL DEFAULT 0,
  allowances DOUBLE PRECISION NOT NULL DEFAULT 0,
  deductions DOUBLE PRECISION NOT NULL DEFAULT 0,
  tax_withheld DOUBLE PRECISION NOT NULL DEFAULT 0,
  net_pay DOUBLE PRECISION NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_items_run ON payroll_items(payroll_run_id);

-- 4. Phase 5: Hotel Housekeeping, Maintenance & Seasonal Pricing
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS housekeeping_status TEXT NOT NULL DEFAULT 'clean' CHECK(housekeeping_status IN ('clean','dirty','inspecting','out_of_order'));

CREATE TABLE IF NOT EXISTS housekeeping_tasks (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  assigned_to_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  task_type TEXT NOT NULL DEFAULT 'turnover' CHECK(task_type IN ('turnover','deep_clean','inspection','turndown')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_progress','completed','verified')),
  notes TEXT NOT NULL DEFAULT '',
  verified_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_housekeeping_biz ON housekeeping_tasks(business_id, status, room_id);

CREATE TABLE IF NOT EXISTS maintenance_requests (
  id TEXT PRIMARY KEY,
  ticket_ref TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','resolved','closed')),
  reported_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  assigned_to TEXT NOT NULL DEFAULT '',
  resolution_notes TEXT NOT NULL DEFAULT '',
  cost_estimate DOUBLE PRECISION NOT NULL DEFAULT 0,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_maintenance_biz ON maintenance_requests(business_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS room_seasonal_rates (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  category_id TEXT REFERENCES room_categories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  multiplier DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  fixed_override_price DOUBLE PRECISION,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_room_seasonal_biz ON room_seasonal_rates(business_id, is_active, start_date, end_date);

-- 5. Phase 7 & 10 & 11: Business Verification, Marketplace Visibility, Platform Announcements, Support & Knowledge Base
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'verified' CHECK(verification_status IN ('unverified','pending','verified','rejected'));
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_marketplace_published INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS platform_announcements (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info' CHECK(severity IN ('info','warning','maintenance')),
  audience TEXT NOT NULL DEFAULT 'all' CHECK(audience IN ('all','businesses','customers','riders')),
  is_active INTEGER NOT NULL DEFAULT 1,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  ticket_ref TEXT NOT NULL UNIQUE,
  business_id TEXT REFERENCES businesses(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portal_origin TEXT NOT NULL DEFAULT 'business' CHECK(portal_origin IN ('customer','business','staff','rider')),
  category TEXT NOT NULL DEFAULT 'general',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
  subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','waiting_user','resolved','closed')),
  assigned_to_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolution_notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_support_tickets_biz ON support_tickets(business_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_user ON support_tickets(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS support_ticket_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  sender_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  sender_name TEXT NOT NULL,
  sender_role TEXT NOT NULL,
  message TEXT NOT NULL,
  attachment_url TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_support_msgs_ticket ON support_ticket_messages(ticket_id, created_at ASC);

CREATE TABLE IF NOT EXISTS knowledge_base_articles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  summary TEXT NOT NULL,
  body_markdown TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT 'all' CHECK(audience IN ('all','business','customer','rider')),
  is_published INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed essential Knowledge Base onboarding & troubleshooting articles
INSERT INTO knowledge_base_articles (id, slug, title, category, summary, body_markdown, audience, is_published)
VALUES
  ('kb_onboarding_guide', 'getting-started-business-setup', 'Getting Started: Branches, Departments, Menu & Payments', 'Onboarding', 'Step-by-step setup guide for hotels, restaurants, bars and lounges on HOSPITALITY OS.', '1. Complete your business profile and branch operating hours.\n2. Configure Kitchen, Bar, Reception, and Delivery departments along with response SLAs.\n3. Add meals and drinks from the Smart Menu Catalogue and set 7-day weekly schedules.\n4. Connect your own Paystack keys and verified bank account in Payment Settings.\n5. Create individual staff accounts and assign strict role permissions.', 'business', 1),
  ('kb_order_eta_faq', 'managing-department-orders-and-eta', 'Managing Incoming Orders, Preparation ETAs & Escalations', 'Operations', 'How Kitchen and Bar staff accept, reject or request more time cleanly without losing sales.', 'Every incoming customer or QR order starts in RECEIVED state.\n- Click ACCEPT ORDER and confirm your preparation minutes.\n- Need extra time? Click + More Time with a brief reason to automatically update the customer timeline and notification log.\n- Only reject orders with a clear reason so inventory and folios stay reconciled.', 'business', 1),
  ('kb_rider_gps_privacy', 'rider-dispatch-and-live-gps-privacy', 'Hybrid Rider Dispatch & Live GPS Tracking Privacy Rules', 'Delivery', 'Understanding in-house vs external pool riders, browser GPS limits, and customer contact masking.', 'Live GPS runs strictly while you have an active delivery accepted and the browser/PWA tab remains active. Tracking halts automatically once marked Delivered or Cancelled, and customer phone numbers and full street addresses are masked in completed history.', 'rider', 1),
  ('kb_customer_tracking_faq', 'tracking-orders-and-room-bookings', 'Tracking Your Food Orders, Deliveries & Hotel Bookings', 'Customers', 'How to check live kitchen status, delivery ETA, and hotel check-in details.', 'Open My Orders in the Customer Portal for real-time stage progress, prep estimates, and live map links when a rider is on the way. For Room Service, select an active confirmed or checked-in room reservation.', 'customer', 1)
ON CONFLICT (slug) DO NOTHING;

-- 6. Enable RLS policies for all new tenant-scoped tables
DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'purchase_requests',
    'supplier_invoices',
    'supplier_payments',
    'employee_attendance',
    'employee_shift_schedules',
    'employee_leave_requests',
    'employee_disciplinary_records',
    'payroll_runs',
    'payroll_items',
    'housekeeping_tasks',
    'maintenance_requests',
    'room_seasonal_rates'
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
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hospitality_rls_enforced;
