import { getDb, newId, withTransaction, type DbClient } from './client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { ensureDefaultSubscriptionPlans } from '@/lib/saas/plans';
import { ensureBusinessSubscriptionInitialized } from '@/lib/saas/subscriptions';
import { ensureGlobalCatalogueSeeded } from '@/lib/menu/catalogue';
import { ensureDefaultMealPeriods } from '@/lib/menu/scheduler';
import { ensureDefaultEmailTemplates, syncBusinessEmailDirectory } from '@/lib/email/centre';

export async function ensureGnvPlatformBaseline(db: DbClient): Promise<void> {
  await ensureDefaultSubscriptionPlans(db);
  await ensureGlobalCatalogueSeeded(db);
  await ensureDefaultEmailTemplates(db);
  const testAdminPassword =
    process.env.NODE_ENV === 'test' ? process.env.TEST_PLATFORM_ADMIN_PASSWORD?.trim() : undefined;
  if (testAdminPassword) {
    const pwHash = hashPassword(testAdminPassword);
    const superAdmin = await db
      .prepare(`SELECT id FROM users WHERE LOWER(email) = 'superadmin@gnvworldwide.com'`)
      .get();
    if (!superAdmin) {
      await db
        .prepare(
          `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, platform_role)
           VALUES ('usr_gnv_superadmin', 'superadmin@gnvworldwide.com', '+2348000000001', ?, 'GNV Platform Super Admin', 'platform_admin', 'super_admin')`
        )
        .run(pwHash);
    }

    const supportAdmin = await db
      .prepare(`SELECT id FROM users WHERE LOWER(email) = 'supportadmin@gnvworldwide.com'`)
      .get();
    if (!supportAdmin) {
      await db
        .prepare(
          `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, platform_role)
           VALUES ('usr_gnv_support', 'supportadmin@gnvworldwide.com', '+2348000000002', ?, 'GNV Support Administrator', 'platform_admin', 'support_admin')`
        )
        .run(pwHash);
    }

    // Ensure platform_staff_profiles exist for seeded test platform admins
    await db
      .prepare(
        `INSERT INTO platform_staff_profiles (
           id, user_id, role_id, department, job_title,
           account_status, employment_status, invitation_status, mfa_enforced, activated_at, created_at, updated_at
         )
         SELECT 'pstf_seed_sa', 'usr_gnv_superadmin', 'role_super_admin', 'Executive Operations', 'Platform Super Admin',
                'active', 'active', 'accepted', 1, datetime('now'), datetime('now'), datetime('now')
         WHERE EXISTS (SELECT 1 FROM users WHERE id = 'usr_gnv_superadmin')
           AND NOT EXISTS (SELECT 1 FROM platform_staff_profiles WHERE user_id = 'usr_gnv_superadmin')`
      )
      .run();

    await db
      .prepare(
        `INSERT INTO platform_staff_profiles (
           id, user_id, role_id, department, job_title,
           managing_super_admin_id, supervisor_user_id,
           account_status, employment_status, invitation_status, mfa_enforced, activated_at, created_at, updated_at
         )
         SELECT 'pstf_seed_sup', 'usr_gnv_support', 'role_support_admin', 'Customer & Business Support', 'Support Admin',
                'usr_gnv_superadmin', 'usr_gnv_superadmin',
                'active', 'active', 'accepted', 1, datetime('now'), datetime('now'), datetime('now')
         WHERE EXISTS (SELECT 1 FROM users WHERE id = 'usr_gnv_support')
           AND NOT EXISTS (SELECT 1 FROM platform_staff_profiles WHERE user_id = 'usr_gnv_support')`
      )
      .run();
  }

  const billingCfg = await db
    .prepare(`SELECT key FROM platform_settings WHERE key = 'gnv_billing_config'`)
    .get();
  if (!billingCfg) {
    await db
      .prepare(
        `INSERT INTO platform_settings (key, value_json, updated_by_user_id)
         VALUES ('gnv_billing_config', ?, NULL)`
      )
      .run(
        JSON.stringify({
          companyName: 'GNV WORLDWIDE LIMITED',
          bankName: 'UBA (United Bank for Africa)',
          accountName: 'GNV WORLDWIDE LIMITED',
          accountNumber: '1032106454',
          swiftCode: 'UNAFNGLA',
          instructions:
            'Transfer the exact annual invoice total to GNV WORLDWIDE LIMITED (UBA: 1032106454 • SWIFT: UNAFNGLA) and include your Payment Reference. Submit your transfer details below for Super Admin verification.',
          supportEmail: 'support@hospitalityos.ng',
          supportPhone: '+234 9100788490',
          defaultGraceDays: 7,
        })
      );
  }

  const allBiz = (await db.prepare(`SELECT id FROM businesses`).all()) as Array<{ id: string }>;
  for (const b of allBiz) {
    await ensureBusinessSubscriptionInitialized(db, b.id);
    await ensureDefaultMealPeriods(db, b.id);
  }
  // Backfill newly added hotel guest-ID permissions for legacy front-office & management roles
  const staffToUpgrade = (await db
    .prepare(
      `SELECT id, role, permissions_json FROM employees
       WHERE role IN ('ceo', 'manager', 'branch_manager', 'receptionist', 'supervisor')`
    )
    .all()) as Array<{ id: string; role: string; permissions_json: string }>;

  for (const emp of staffToUpgrade) {
    let perms: string[] = [];
    try {
      const parsed = JSON.parse(emp.permissions_json || '[]');
      if (Array.isArray(parsed)) perms = parsed;
    } catch {
      perms = [];
    }
    let changed = false;
    if (!perms.includes('customers.id.view') && perms.includes('customers.view')) {
      perms.push('customers.id.view');
      changed = true;
    }
    if (
      emp.role !== 'supervisor' &&
      !perms.includes('customers.id.manage') &&
      perms.includes('customers.manage')
    ) {
      perms.push('customers.id.manage');
      changed = true;
    }
    if (
      (emp.role === 'manager' || emp.role === 'branch_manager' || emp.role === 'supervisor') &&
      !perms.includes('tables.manage')
    ) {
      perms.push('tables.manage');
      changed = true;
    }
    if (emp.role === 'ceo') {
      for (const p of ROLE_DEFAULT_PERMISSIONS.ceo) {
        if (!perms.includes(p)) {
          perms.push(p);
          changed = true;
        }
      }
    }
    if (changed) {
      await db
        .prepare(`UPDATE employees SET permissions_json = ? WHERE id = ?`)
        .run(JSON.stringify(perms), emp.id);
    }
  }

  await syncBusinessEmailDirectory(db);
}

export async function seedDevelopmentDemoData(): Promise<{ seeded: boolean; message: string }> {
  const explicitNonProduction =
    process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
  if (
    !explicitNonProduction ||
    process.env.VERCEL_ENV === 'production' ||
    process.env.ENABLE_DEMO_SEEDING !== 'true'
  ) {
    throw new Error(
      'Demo seeding is disabled. Set NODE_ENV to development or test and ENABLE_DEMO_SEEDING=true outside production.'
    );
  }

  const db = await getDb();
  const existing = (await db.prepare(`SELECT COUNT(*) AS cnt FROM businesses`).get()) as { cnt: number };
  if (existing.cnt > 0) {
    await ensureGnvPlatformBaseline(db);
    return { seeded: false, message: 'Database already contains businesses; ensured GNV SaaS plans, Super Admin & baseline licences.' };
  }

  await withTransaction(async (tx) => {
    const pwHash = hashPassword('DemoPass123!');

    // =========================================================================
    // TENANT 1: Aurelia Grand Hotel & Suites (Lagos) — Multi-department Hotel
    // =========================================================================
    const biz1 = 'biz_aurelia';
    const branch1 = 'br_aurelia_vi';
    const branch1b = 'br_aurelia_ikeja';

    await tx
      .prepare(
        `INSERT INTO businesses (id, slug, name, category, currency, tax_rate, service_charge_rate, default_closing_time, timezone)
         VALUES (?, ?, ?, ?, 'NGN', 7.5, 5.0, '00:00', 'Africa/Lagos')`
      )
      .run(biz1, 'aurelia-grand-hotel', 'Aurelia Grand Hotel & Suites', 'Hotels');

    await tx
      .prepare(
        `INSERT INTO business_profiles (business_id, logo_url, cover_url, description, phone, email, website, operating_hours, services_json, rating_avg, review_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 4.8, 24)`
      )
      .run(
        biz1,
        '/icons/icon-192.svg',
        '/images/cover-hotel.svg',
        'Luxury waterfront hotel, fine dining restaurant, sky bar, and executive conference suites in Victoria Island.',
        '+234 800 555 0101',
        'concierge@aureliagrand.example',
        'https://aureliagrand.example',
        '24 Hours Daily',
        JSON.stringify(['Accommodation', 'Fine Dining', 'Sky Bar', 'Laundry & Pressing', 'Room Service', 'Delivery'])
      );

    await tx
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, latitude, longitude, phone, timezone, closing_time, is_primary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 6.4281, 3.4219, ?, 'Africa/Lagos', '00:00', 1)`
      )
      .run(
        branch1,
        biz1,
        'Victoria Island Flagship',
        'VI-01',
        '14 Adeola Odeku Street, Victoria Island',
        'Lagos',
        'Lagos',
        'Nigeria',
        '+234 800 555 0101'
      );

    await tx
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, latitude, longitude, phone, timezone, closing_time, is_primary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 6.6018, 3.3515, ?, 'Africa/Lagos', '00:00', 0)`
      )
      .run(
        branch1b,
        biz1,
        'Ikeja GRA Annex',
        'IKJ-02',
        '8 Joel Ogunnaike Street, Ikeja GRA',
        'Lagos',
        'Lagos',
        'Nigeria',
        '+234 800 555 0102'
      );

    const deptRec1 = 'dept_au_rec';
    const deptKit1 = 'dept_au_kit';
    const deptBar1 = 'dept_au_bar';
    const deptLnd1 = 'dept_au_lnd';

    const depts1 = [
      [deptRec1, 'Front Desk & Reception', 'reception', 'Room reservations, check-in, check-out & guest folios'],
      [deptKit1, 'Executive Kitchen', 'kitchen', 'Hot meals, grill, room service dining & recipe inventory'],
      [deptBar1, 'Skyline Bar & Lounge', 'bar', 'Cocktails, spirits by shot/glass/bottle, wines & soft drinks'],
      [deptLnd1, 'Laundry & Housekeeping', 'laundry', 'Express pressing, dry cleaning & room linen care'],
    ];
    for (const [id, name, type, desc] of depts1) {
      await tx
        .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type, description) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(id, biz1, branch1, name, type, desc);
    }

    const staff1: Array<[string, string, string, string, string | null, string, string]> = [
      ['usr_au_ceo', 'ceo@aurelia.demo', 'Amaka Okafor (CEO)', 'ceo', null, 'ceo', 'EMP-001'],
      ['usr_au_rec', 'reception@aurelia.demo', 'Tunde Bakare', 'staff', deptRec1, 'receptionist', 'EMP-002'],
      ['usr_au_kit', 'kitchen@aurelia.demo', 'Chef Ngozi Eze', 'staff', deptKit1, 'kitchen', 'EMP-003'],
      ['usr_au_bar', 'bar@aurelia.demo', 'Chidi Nnamdi', 'staff', deptBar1, 'bar', 'EMP-004'],
      ['usr_au_lnd', 'laundry@aurelia.demo', 'Grace Musa', 'staff', deptLnd1, 'housekeeping', 'EMP-005'],
      ['usr_au_acc', 'accountant@aurelia.demo', 'Funke Adewale (Accountant)', 'staff', null, 'accountant', 'EMP-006'],
    ];

    for (const [uid, email, fullName, portalType, deptId, role, empCode] of staff1) {
      await tx
        .prepare(`INSERT INTO users (id, email, phone, password_hash, full_name, portal_type) VALUES (?, ?, '+2348000000000', ?, ?, ?)`)
        .run(uid, email, pwHash, fullName, portalType);

      const perms = ROLE_DEFAULT_PERMISSIONS[role as keyof typeof ROLE_DEFAULT_PERMISSIONS] ?? [];
      await tx
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(newId('emp'), uid, biz1, branch1, deptId, role, empCode, JSON.stringify(perms));
    }
    await tx
      .prepare(`UPDATE businesses SET owner_user_id = 'usr_au_ceo' WHERE id = ?`)
      .run(biz1);

    for (let i = 1; i <= 6; i++) {
      await tx
        .prepare(`INSERT INTO tables (id, business_id, branch_id, table_number, zone, capacity) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(newId('tbl'), biz1, branch1, `T${i}`, i <= 3 ? 'Main Dining' : 'Rooftop Lounge', 4);
    }

    const catDelux = newId('rcat');
    const catExec = newId('rcat');
    await tx
      .prepare(
        `INSERT INTO room_categories (id, business_id, branch_id, name, description, base_price, max_occupancy, amenities_json)
         VALUES (?, ?, ?, 'Deluxe King', 'King bed, lagoon view, workspace, high-speed Wi-Fi & breakfast', 85000, 2, ?)`
      )
      .run(catDelux, biz1, branch1, JSON.stringify(['King Bed', 'Wi-Fi', 'Breakfast', 'Ocean View']));

    await tx
      .prepare(
        `INSERT INTO room_categories (id, business_id, branch_id, name, description, base_price, max_occupancy, amenities_json)
         VALUES (?, ?, ?, 'Executive Suite', 'Separate living lounge, soaking tub, airport transfer & butler service', 165000, 3, ?)`
      )
      .run(catExec, biz1, branch1, JSON.stringify(['Lounge', 'Jacuzzi', 'Butler', 'Airport Pickup']));

    const roomsData: Array<[string, string, string, number, string, string, string[]]> = [
      ['101', '1', catDelux, 85000, 'Lagoon-facing Deluxe King Room', 'available', ['/images/room-deluxe.svg']],
      ['102', '1', catDelux, 85000, 'Corner Deluxe King Room with balcony', 'available', ['/images/room-deluxe.svg']],
      ['201', '2', catExec, 165000, 'Panoramic Executive Suite', 'available', ['/images/room-suite.svg']],
      ['202', '2', catExec, 165000, 'Presidential Terrace Suite', 'available', ['/images/room-suite.svg']],
    ];
    for (const [num, floor, catId, price, desc, status, imgs] of roomsData) {
      await tx
        .prepare(
          `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, floor, price_per_night, description, images_json, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(newId('rm'), biz1, branch1, catId, num, floor, price, desc, JSON.stringify(imgs), status);
    }

    const catAuRice = 'pcat_au_rice';
    const catAuSoup = 'pcat_au_soup';
    const catAuGrill = 'pcat_au_grill';
    const catAuSnack = 'pcat_au_snack';
    const catAuDessert = 'pcat_au_dessert';
    const catAuSpirits = 'pcat_au_spirits';
    const catAuCocktails = 'pcat_au_cocktails';
    const catAuSoft = 'pcat_au_soft';
    const catAuJuices = 'pcat_au_juices';
    const catAuWines = 'pcat_au_wines';
    const catAuService = 'pcat_au_service';

    for (const [cid, deptId, cname] of [
      [catAuRice, deptKit1, 'Rice dishes'],
      [catAuSoup, deptKit1, 'Soups'],
      [catAuGrill, deptKit1, 'Grills'],
      [catAuSnack, deptKit1, 'Snacks'],
      [catAuDessert, deptKit1, 'Desserts'],
      [catAuSpirits, deptBar1, 'Spirits'],
      [catAuCocktails, deptBar1, 'Cocktails'],
      [catAuSoft, deptBar1, 'Soft drinks'],
      [catAuJuices, deptBar1, 'Juices'],
      [catAuWines, deptBar1, 'Wines'],
      [catAuService, deptLnd1, 'Laundry & Care'],
    ]) {
      await tx
        .prepare(`INSERT INTO product_categories (id, business_id, department_id, name) VALUES (?, ?, ?, ?)`)
        .run(cid, biz1, deptId, cname);
    }

    const sup1 = newId('sup');
    await tx
      .prepare(
        `INSERT INTO suppliers (id, business_id, name, contact_person, phone, email, address)
         VALUES (?, ?, 'Prime Fresh & Spirits Ltd', 'Ibrahim Musa', '+234 803 111 2233', 'orders@primefresh.example', 'Apapa Logistics Park, Lagos')`
      )
      .run(sup1, biz1);

    const ingRice = 'prd_au_rice';
    const ingChicken = 'prd_au_chicken';
    const ingOil = 'prd_au_oil';
    const mealJollof = 'prd_au_jollof';
    const mealGrill = 'prd_au_grill';

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, supplier_id, is_available)
         VALUES (?, ?, ?, ?, 'Long Grain Rice (Stock)', 'ING-RICE-01', 'ingredient', 'kg', 1800, 0, 50, 50, 10, ?, 0)`
      )
      .run(ingRice, biz1, branch1, deptKit1, sup1);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, supplier_id, is_available)
         VALUES (?, ?, ?, ?, 'Whole Chicken Cut (Stock)', 'ING-CHK-01', 'ingredient', 'kg', 4200, 0, 40, 40, 8, ?, 0)`
      )
      .run(ingChicken, biz1, branch1, deptKit1, sup1);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, supplier_id, is_available)
         VALUES (?, ?, ?, ?, 'Vegetable Oil (Stock)', 'ING-OIL-01', 'ingredient', 'L', 2500, 0, 25, 25, 5, ?, 0)`
      )
      .run(ingOil, biz1, branch1, deptKit1, sup1);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, original_price, opening_qty, current_qty, min_stock_level, is_recipe_item, is_popular, special_offer_label, is_available)
         VALUES (?, ?, ?, ?, ?, 'Smoky Party Jollof & Chicken', 'KIT-JOL-01', '/images/food-rice.svg', 'Wood-fired Nigerian Jollof rice served with spiced roast chicken and plantain.', 'prepared_food', 'plate', 2600, 9500, 11500, 100, 100, 5, 1, 1, 'Chef Special • 17% Off', 1)`
      )
      .run(mealJollof, biz1, branch1, deptKit1, catAuRice);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_recipe_item, is_popular, is_available)
         VALUES (?, ?, ?, ?, ?, 'Chargrilled Herb Chicken Platter', 'KIT-GRL-01', '/images/food-grill.svg', 'Half herb-marinated grilled chicken with garlic butter sauce.', 'prepared_food', 'plate', 2400, 11000, 100, 100, 5, 1, 1, 1)`
      )
      .run(mealGrill, biz1, branch1, deptKit1, catAuGrill);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_popular, is_available)
         VALUES (?, ?, ?, ?, ?, 'Seafood Okra & Poundo Feast', 'KIT-SOP-01', '/images/food-soup.svg', 'Fresh tiger prawns, calamari, croaker fish simmered in rich okra with poundo yam.', 'prepared_food', 'bowl', 4500, 14500, 40, 40, 5, 1, 1)`
      )
      .run('prd_au_seafood', biz1, branch1, deptKit1, catAuSoup);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_popular, is_available)
         VALUES (?, ?, ?, ?, ?, 'Classic Golden Small Chops Box', 'KIT-SNC-01', '/images/food-snack.svg', 'Spring rolls, samosas, puff-puff, and peppered gizzard bites.', 'prepared_food', 'box', 1800, 6500, 60, 60, 8, 0, 1)`
      )
      .run('prd_au_snacks', biz1, branch1, deptKit1, catAuSnack);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_available)
         VALUES (?, ?, ?, ?, ?, 'Warm Molten Chocolate Fondant', 'KIT-DST-01', '/images/food-dessert.svg', 'Belgian dark chocolate cake with Madagascar vanilla bean gelato.', 'prepared_food', 'plate', 1500, 5500, 40, 40, 5, 1)`
      )
      .run('prd_au_dessert', biz1, branch1, deptKit1, catAuDessert);

    await tx
      .prepare(`INSERT INTO recipes (id, business_id, product_id, ingredient_product_id, quantity_required, unit) VALUES (?, ?, ?, ?, 250, 'g')`)
      .run(newId('rcp'), biz1, mealJollof, ingRice);
    await tx
      .prepare(`INSERT INTO recipes (id, business_id, product_id, ingredient_product_id, quantity_required, unit) VALUES (?, ?, ?, ?, 300, 'g')`)
      .run(newId('rcp'), biz1, mealJollof, ingChicken);
    await tx
      .prepare(`INSERT INTO recipes (id, business_id, product_id, ingredient_product_id, quantity_required, unit) VALUES (?, ?, ?, ?, 50, 'mL')`)
      .run(newId('rcp'), biz1, mealJollof, ingOil);
    await tx
      .prepare(`INSERT INTO recipes (id, business_id, product_id, ingredient_product_id, quantity_required, unit) VALUES (?, ?, ?, ?, 450, 'g')`)
      .run(newId('rcp'), biz1, mealGrill, ingChicken);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, supplier_id, is_fractional, bottle_volume_ml, serving_size_ml, open_bottle_remaining_ml, is_popular, is_available)
         VALUES (?, ?, ?, ?, ?, 'Hennessy VSOP (Shot 50mL)', 'BAR-HEN-01', '/images/drink-spirit.svg', 'Cognac served in 50mL neat shots or full 750mL bottle.', 'beverage', 'shot', 65000, 7500, 20, 20, 4, ?, 1, 750, 50, 0, 1, 1)`
      )
      .run('prd_au_hennessy', biz1, branch1, deptBar1, catAuSpirits, sup1);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, original_price, opening_qty, current_qty, min_stock_level, supplier_id, is_fractional, is_popular, special_offer_label, is_available)
         VALUES (?, ?, ?, ?, ?, 'Craft Chapman Mocktail', 'BAR-CHP-01', '/images/drink-cocktail.svg', 'Signature chilled citrus & bitters house blend.', 'beverage', 'glass', 1200, 4500, 5500, 80, 80, 10, ?, 0, 1, 'Happy Hour Deal', 1)`
      )
      .run('prd_au_chapman', biz1, branch1, deptBar1, catAuCocktails, sup1);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, supplier_id, is_popular, is_available)
         VALUES (?, ?, ?, ?, ?, 'Chilled Coca-Cola / Sprite (Can)', 'BAR-SFT-01', '/images/drink-soft.svg', 'Ice-cold 330mL soft drink served with lime.', 'beverage', 'can', 400, 1500, 150, 150, 20, ?, 1, 1)`
      )
      .run('prd_au_soft', biz1, branch1, deptBar1, catAuSoft, sup1);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, supplier_id, is_available)
         VALUES (?, ?, ?, ?, ?, 'Fresh Pressed Pineapple Ginger Juice', 'BAR-JUC-01', '/images/drink-juice.svg', 'Cold-pressed sweet pineapple, mint & fiery ginger.', 'beverage', 'glass', 900, 3500, 60, 60, 10, ?, 1)`
      )
      .run('prd_au_juice', biz1, branch1, deptBar1, catAuJuices, sup1);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, supplier_id, is_available)
         VALUES (?, ?, ?, ?, ?, 'Cabernet Sauvignon Reserve (Bottle)', 'BAR-WIN-01', '/images/drink-wine.svg', 'Full-bodied 750mL red wine with notes of dark plum and oak.', 'beverage', 'bottle', 14000, 32000, 30, 30, 5, ?, 1)`
      )
      .run('prd_au_wine', biz1, branch1, deptBar1, catAuWines, sup1);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_available)
         VALUES (?, ?, ?, ?, ?, 'Express Suit Dry Clean & Press', 'LND-SUT-01', '/images/service-laundry.svg', 'Same-day 4-hour laundry and steam press service.', 'service', 'pcs', 800, 5000, 999, 999, 0, 1)`
      )
      .run('prd_au_laundry', biz1, branch1, deptLnd1, catAuService);

    // =========================================================================
    // TENANT 2: Velvet Ember Lounge & Club (Abuja) — Late-Night 05:00 AM Close
    // =========================================================================
    const biz2 = 'biz_velvet';
    const branch2 = 'br_velvet_wuse';

    await tx
      .prepare(
        `INSERT INTO businesses (id, slug, name, category, currency, tax_rate, service_charge_rate, default_closing_time, timezone)
         VALUES (?, ?, ?, ?, 'NGN', 7.5, 5.0, '05:00', 'Africa/Lagos')`
      )
      .run(biz2, 'velvet-ember-lounge', 'Velvet Ember Lounge & Club', 'Clubs');

    await tx
      .prepare(
        `INSERT INTO business_profiles (business_id, logo_url, cover_url, description, phone, email, operating_hours, services_json, rating_avg, review_count)
         VALUES (?, '/icons/icon-192.svg', '/images/cover-lounge.svg', ?, ?, ?, ?, ?, 4.6, 15)`
      )
      .run(
        biz2,
        'Premium nightlife lounge, craft cocktail bar, and late-night grill operating until 4:00 AM with 05:00 AM automated shift close.',
        '+234 800 777 0202',
        'vip@velvetember.example',
        '5:00 PM – 4:00 AM',
        JSON.stringify(['VIP Lounge', 'Cocktail Bar', 'Late-Night Grill', 'Bottle Service', 'Delivery'])
      );

    await tx
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, latitude, longitude, phone, timezone, closing_time, is_primary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 9.0765, 7.4760, ?, 'Africa/Lagos', '05:00', 1)`
      )
      .run(
        branch2,
        biz2,
        'Wuse II Flagship',
        'WS-01',
        '22 Aminu Kano Crescent, Wuse II',
        'Abuja',
        'FCT',
        'Nigeria',
        '+234 800 777 0202'
      );

    const deptBar2 = 'dept_ve_bar';
    const deptKit2 = 'dept_ve_kit';
    await tx
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type, description) VALUES (?, ?, ?, 'Main VIP Bar', 'bar', 'VIP bottle service and cocktails')`)
      .run(deptBar2, biz2, branch2);
    await tx
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type, description) VALUES (?, ?, ?, 'Suya & Tapas Grill', 'kitchen', 'Late-night small plates and grills')`)
      .run(deptKit2, biz2, branch2);

    await tx
      .prepare(`INSERT INTO users (id, email, phone, password_hash, full_name, portal_type) VALUES ('usr_ve_ceo', 'ceo@velvet.demo', '+2348000000010', ?, 'Damilola Adeyemi (CEO)', 'ceo')`)
      .run(pwHash);
    await tx
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
         VALUES (?, 'usr_ve_ceo', ?, ?, NULL, 'ceo', 'VE-001', ?)`
      )
      .run(newId('emp'), biz2, branch2, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.ceo));
    await tx
      .prepare(`UPDATE businesses SET owner_user_id = 'usr_ve_ceo' WHERE id = ?`)
      .run(biz2);

    for (let i = 1; i <= 4; i++) {
      await tx
        .prepare(`INSERT INTO tables (id, business_id, branch_id, table_number, zone, capacity) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(newId('tbl'), biz2, branch2, `VIP-${i}`, 'VIP Lounge', 6);
    }

    const catVeGrill = 'pcat_ve_grill';
    const catVeCock = 'pcat_ve_cock';
    const catVeSoft = 'pcat_ve_soft';
    for (const [cid, did, cn] of [
      [catVeGrill, deptKit2, 'Grills'],
      [catVeCock, deptBar2, 'Cocktails'],
      [catVeSoft, deptBar2, 'Soft drinks'],
    ]) {
      await tx
        .prepare(`INSERT INTO product_categories (id, business_id, department_id, name) VALUES (?, ?, ?, ?)`)
        .run(cid, biz2, did, cn);
    }

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_popular, is_available)
         VALUES (?, ?, ?, ?, ?, 'Suya Beef Skewers Platter', 'VE-SUY-01', '/images/food-grill.svg', 'Spiced suya platter with red onions and yaji.', 'prepared_food', 'plate', 2200, 8500, 60, 60, 10, 1, 1)`
      )
      .run(newId('prd'), biz2, branch2, deptKit2, catVeGrill);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, original_price, opening_qty, current_qty, min_stock_level, is_popular, special_offer_label, is_available)
         VALUES (?, ?, ?, ?, ?, 'Velvet Sunset Passion Cocktail', 'VE-CCK-01', '/images/drink-cocktail.svg', 'Vodka, passion fruit puree, hibiscus reduction & crushed ice.', 'beverage', 'glass', 1800, 6500, 8000, 90, 90, 10, 1, 'Nightlife 20% Off', 1)`
      )
      .run(newId('prd'), biz2, branch2, deptBar2, catVeCock);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_available)
         VALUES (?, ?, ?, ?, ?, 'Sparkling Botanical Water (750mL)', 'VE-WTR-01', '/images/drink-soft.svg', 'Chilled sparkling table water with citrus twist.', 'beverage', 'bottle', 500, 2500, 120, 120, 15, 1)`
      )
      .run(newId('prd'), biz2, branch2, deptBar2, catVeSoft);

    // =========================================================================
    // TENANT 3: Lagos Spice Kitchen (Lagos) — Dedicated Modern Restaurant
    // =========================================================================
    const biz3 = 'biz_lagos_spice';
    const branch3 = 'br_ls_lekki';
    const deptKit3 = 'dept_ls_kit';
    const deptBar3 = 'dept_ls_bar';

    await tx
      .prepare(
        `INSERT INTO businesses (id, slug, name, category, currency, tax_rate, service_charge_rate, default_closing_time, timezone)
         VALUES (?, ?, ?, 'Restaurants', 'NGN', 7.5, 5.0, '23:00', 'Africa/Lagos')`
      )
      .run(biz3, 'lagos-spice-kitchen', 'Lagos Spice Kitchen');

    await tx
      .prepare(
        `INSERT INTO business_profiles (business_id, logo_url, cover_url, description, phone, email, operating_hours, services_json, rating_avg, review_count)
         VALUES (?, '/icons/icon-192.svg', '/images/food-rice.svg', ?, ?, ?, '9:00 AM – 11:00 PM', ?, 4.9, 31)`
      )
      .run(
        biz3,
        'Contemporary West African kitchen famous for smoky firewood rice, native soups, swallow, and chilled palm infusions.',
        '+234 800 333 0303',
        'orders@lagosspice.example',
        JSON.stringify(['Dine-In', 'Takeaway', 'Express Delivery', 'Fresh Juices & Drinks'])
      );

    await tx
      .prepare(
        `INSERT INTO branches (id, business_id, name, code, address, city, state, country, latitude, longitude, phone, timezone, closing_time, is_primary)
         VALUES (?, ?, 'Lekki Phase 1 Bistro', 'LK-01', '18 Admiralty Way, Lekki Phase 1', 'Lagos', 'Lagos', 'Nigeria', 6.4478, 3.4723, '+234 800 333 0303', 'Africa/Lagos', '23:00', 1)`
      )
      .run(branch3, biz3);

    await tx
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type, description) VALUES (?, ?, ?, 'Main Restaurant Kitchen', 'kitchen', 'Hot kitchen, soups, swallow & firewood rice')`)
      .run(deptKit3, biz3, branch3);
    await tx
      .prepare(`INSERT INTO departments (id, business_id, branch_id, name, type, description) VALUES (?, ?, ?, 'Juice & Mocktail Bar', 'bar', 'Juices, soft drinks, wines & spritzes')`)
      .run(deptBar3, biz3, branch3);

    for (let i = 1; i <= 5; i++) {
      await tx
        .prepare(`INSERT INTO tables (id, business_id, branch_id, table_number, zone, capacity) VALUES (?, ?, ?, ?, 'Bistro Floor', 4)`)
        .run(newId('tbl'), biz3, branch3, `B${i}`);
    }

    const catLsRice = 'pcat_ls_rice';
    const catLsSwallow = 'pcat_ls_swallow';
    const catLsSoup = 'pcat_ls_soup';
    const catLsJuice = 'pcat_ls_juice';
    for (const [cid, did, cn] of [
      [catLsRice, deptKit3, 'Rice dishes'],
      [catLsSwallow, deptKit3, 'Swallow'],
      [catLsSoup, deptKit3, 'Soups'],
      [catLsJuice, deptBar3, 'Juices'],
    ]) {
      await tx
        .prepare(`INSERT INTO product_categories (id, business_id, department_id, name) VALUES (?, ?, ?, ?)`)
        .run(cid, biz3, did, cn);
    }

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, original_price, opening_qty, current_qty, min_stock_level, is_popular, special_offer_label, is_available)
         VALUES (?, ?, ?, ?, ?, 'Asun Pepper Rice Bowl', 'LS-ASN-01', '/images/food-rice.svg', 'Peppered smoky goat meat tossed in basmati fried rice with sweet plantain.', 'prepared_food', 'plate', 2500, 8900, 10500, 80, 80, 8, 1, 'Bestseller • 15% Off', 1)`
      )
      .run(newId('prd'), biz3, branch3, deptKit3, catLsRice);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_popular, is_available)
         VALUES (?, ?, ?, ?, ?, 'Banga Soup & Starch Platter', 'LS-BNG-01', '/images/food-soup.svg', 'Delta palm-nut soup slow-cooked with dry catfish, beef & warm yellow starch.', 'prepared_food', 'plate', 3000, 10500, 50, 50, 5, 1, 1)`
      )
      .run(newId('prd'), biz3, branch3, deptKit3, catLsSoup);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_available)
         VALUES (?, ?, ?, ?, ?, 'Hot Pounded Yam Wrap', 'LS-SWL-01', '/images/food-soup.svg', 'Smooth hand-pounded yam swallow portion.', 'prepared_food', 'wrap', 500, 2000, 100, 100, 10, 1)`
      )
      .run(newId('prd'), biz3, branch3, deptKit3, catLsSwallow);

    await tx
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, category_id, name, sku, image_url, description, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_popular, is_available)
         VALUES (?, ?, ?, ?, ?, 'Zobo Hibiscus Citrus Spritz', 'LS-ZBO-01', '/images/drink-juice.svg', 'Spiced hibiscus infusion with pineapple, cloves & fresh mint.', 'beverage', 'bottle', 600, 2800, 100, 100, 12, 1, 1)`
      )
      .run(newId('prd'), biz3, branch3, deptBar3, catLsJuice);

    const custUserId = 'usr_demo_customer';
    const custId = 'cus_demo_customer';
    await tx
      .prepare(`INSERT INTO users (id, email, phone, password_hash, full_name, portal_type) VALUES (?, 'guest@hospitality.demo', '+2348091234567', ?, 'Zainab Ibrahim', 'customer')`)
      .run(custUserId, pwHash);
    await tx
      .prepare(`INSERT INTO customers (id, user_id, full_name, email, phone, loyalty_points) VALUES (?, ?, 'Zainab Ibrahim', 'guest@hospitality.demo', '+2348091234567', 120)`)
      .run(custId, custUserId);
  });

  await ensureGnvPlatformBaseline(db);
  return { seeded: true, message: 'Demo multi-tenant businesses, GNV Super Admin, plans, staff, and customer accounts seeded.' };
}
