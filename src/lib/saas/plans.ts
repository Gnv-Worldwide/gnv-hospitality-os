import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { DomainError, safeJsonParse } from '@/lib/utils/format';

export const SAAS_FEATURES = {
  BASIC_HOTEL: 'basic_hotel',
  CUSTOMER_MANAGEMENT: 'customer_management',
  BOOKING_MANAGEMENT: 'booking_management',
  CHECKIN_CHECKOUT: 'checkin_checkout',
  BASIC_REPORTS: 'basic_reports',
  RESTAURANT_POS: 'restaurant_pos',
  INVENTORY_MANAGEMENT: 'inventory_management',
  HOUSEKEEPING: 'housekeeping',
  EXPENSE_MANAGEMENT: 'expense_management',
  ADVANCED_REPORTS: 'advanced_reports',
  PAYMENT_INTEGRATIONS: 'payment_integrations',
  MULTI_DEPARTMENT: 'multi_department',
  ADVANCED_PERMISSIONS: 'advanced_permissions',
  AUDIT_LOGS: 'audit_logs',
  PRIORITY_SUPPORT: 'priority_support',
  OFFLINE_MODE: 'offline_mode',
  CUSTOM_INTEGRATIONS: 'custom_integrations',
} as const;

export type SaasFeatureKey = (typeof SAAS_FEATURES)[keyof typeof SAAS_FEATURES];

export const FEATURE_LABELS: Record<SaasFeatureKey, string> = {
  basic_hotel: 'Basic Hotel & Room Management',
  customer_management: 'Centralized Customer Database & Folios',
  booking_management: 'Online & Walk-In Room Booking Management',
  checkin_checkout: 'Check-In, Check-Out & Reception Desk',
  basic_reports: 'Daily Department & Basic Sales Reports',
  restaurant_pos: 'Restaurant POS, Bar & Kitchen Split Routing',
  inventory_management: 'Recipe & Fractional Inventory Control',
  housekeeping: 'Housekeeping & Laundry Operations',
  expense_management: 'Operating Expense & Vendor Tracking',
  advanced_reports: 'Executive P&L, Variance & Exportable Reports',
  payment_integrations: 'Business Paystack & Bank Settlement Config',
  multi_department: 'Unlimited Multi-Department Management',
  advanced_permissions: 'Granular RBAC & Management Approval Workflows',
  audit_logs: 'Immutable Loss Prevention & Audit Trail',
  priority_support: 'Priority GNV Support & Onboarding',
  offline_mode: 'Offline IndexedDB Queue & Conflict-Safe Sync',
  custom_integrations: 'Custom Integrations & Dedicated SLA',
};

const ESSENTIAL_FEATURES: SaasFeatureKey[] = [
  SAAS_FEATURES.BASIC_HOTEL,
  SAAS_FEATURES.CUSTOMER_MANAGEMENT,
  SAAS_FEATURES.BOOKING_MANAGEMENT,
  SAAS_FEATURES.CHECKIN_CHECKOUT,
  SAAS_FEATURES.BASIC_REPORTS,
];

const PROFESSIONAL_FEATURES: SaasFeatureKey[] = [
  ...ESSENTIAL_FEATURES,
  SAAS_FEATURES.RESTAURANT_POS,
  SAAS_FEATURES.INVENTORY_MANAGEMENT,
  SAAS_FEATURES.HOUSEKEEPING,
  SAAS_FEATURES.EXPENSE_MANAGEMENT,
  SAAS_FEATURES.ADVANCED_REPORTS,
  SAAS_FEATURES.PAYMENT_INTEGRATIONS,
];

const ENTERPRISE_FEATURES: SaasFeatureKey[] = [
  ...PROFESSIONAL_FEATURES,
  SAAS_FEATURES.MULTI_DEPARTMENT,
  SAAS_FEATURES.ADVANCED_PERMISSIONS,
  SAAS_FEATURES.AUDIT_LOGS,
  SAAS_FEATURES.PRIORITY_SUPPORT,
  SAAS_FEATURES.OFFLINE_MODE,
];

const CUSTOM_ENTERPRISE_FEATURES: SaasFeatureKey[] = [
  ...ENTERPRISE_FEATURES,
  SAAS_FEATURES.CUSTOM_INTEGRATIONS,
];

export interface SubscriptionPlanRecord {
  id: string;
  code: string;
  name: string;
  description: string;
  annualPrice: number;
  effectiveAnnualPrice: number;
  currency: string;
  durationDays: number;
  maxStaff: number;
  maxBranches: number;
  billingInterval: 'monthly' | 'quarterly' | 'annual';
  trialDurationDays: number;
  maxStorageMb: number;
  restrictedModules: string[];
  upgradePolicy: string;
  downgradePolicy: string;
  features: SaasFeatureKey[];
  promoDiscountPct: number;
  promoLabel: string;
  isCustom: boolean;
  isActive: boolean;
  isArchived: boolean;
  sortOrder: number;
}

const DEFAULT_PLANS = [
  {
    id: 'plan_essential',
    code: 'essential',
    name: 'Essential',
    description: 'Core front desk, guest management, bookings, check-in/out, and daily operational reporting for single properties.',
    annual_price: 250000,
    max_staff: 3,
    max_branches: 1,
    features: ESSENTIAL_FEATURES,
    is_custom: 0,
    sort_order: 1,
  },
  {
    id: 'plan_professional',
    code: 'professional',
    name: 'Professional',
    description: 'Full hotel, restaurant POS, bar & kitchen routing, recipe inventory, housekeeping, expenses, and merchant payment gateways.',
    annual_price: 450000,
    max_staff: 10,
    max_branches: 1,
    features: PROFESSIONAL_FEATURES,
    is_custom: 0,
    sort_order: 2,
  },
  {
    id: 'plan_enterprise',
    code: 'enterprise',
    name: 'Enterprise',
    description: 'Multi-branch groups with unlimited departments, RBAC approvals, loss prevention audit trails, offline sync, and priority support.',
    annual_price: 850000,
    max_staff: 30,
    max_branches: 5,
    features: ENTERPRISE_FEATURES,
    is_custom: 0,
    sort_order: 3,
  },
  {
    id: 'plan_custom',
    code: 'custom_enterprise',
    name: 'Custom Enterprise',
    description: 'Tailored enterprise hospitality suite with customizable staff and branch quotas, dedicated onboarding, and custom integrations.',
    annual_price: 1200000,
    max_staff: 100,
    max_branches: 20,
    features: CUSTOM_ENTERPRISE_FEATURES,
    is_custom: 1,
    sort_order: 4,
  },
];

export async function ensureDefaultSubscriptionPlans(db: DbClient): Promise<void> {
  const countRow = (await db.prepare(`SELECT COUNT(*) AS cnt FROM subscription_plans`).get()) as { cnt: number } | undefined;
  if (countRow && Number(countRow.cnt) >= DEFAULT_PLANS.length) {
    return;
  }
  const seedPlans = async (exec: DbClient) => {
    const existing = (await exec.prepare(`SELECT code FROM subscription_plans`).all()) as Array<{ code: string }>;
    const existingCodes = new Set(existing.map((r) => r.code));
    for (const plan of DEFAULT_PLANS) {
      if (!existingCodes.has(plan.code)) {
        await exec
          .prepare(
            `INSERT INTO subscription_plans
             (id, code, name, description, annual_price, currency, duration_days, max_staff, max_branches, features_json, promo_discount_pct, promo_label, is_custom, is_active, is_archived, sort_order)
             VALUES (?, ?, ?, ?, ?, 'NGN', 365, ?, ?, ?, 0, '', ?, 1, 0, ?)`
          )
          .run(
            plan.id,
            plan.code,
            plan.name,
            plan.description,
            plan.annual_price,
            plan.max_staff,
            plan.max_branches,
            JSON.stringify(plan.features),
            plan.is_custom,
            plan.sort_order
          );
      }
    }
  };
  if (db.dialect === 'postgres' && !db.rlsContext) {
    const { withPlatformAdminTransaction } = await import('@/lib/db/client');
    await withPlatformAdminTransaction('gnv_plan_seed', seedPlans);
    return;
  }
  await seedPlans(db);
}

export function hydratePlanRow(row: Record<string, unknown>): SubscriptionPlanRecord {
  const annualPrice = Number(row.annual_price || 0);
  const promoDiscountPct = Math.max(0, Math.min(95, Number(row.promo_discount_pct || 0)));
  const effectiveAnnualPrice = Math.max(
    0,
    Math.round(annualPrice * (1 - promoDiscountPct / 100) * 100) / 100
  );
  return {
    id: String(row.id),
    code: String(row.code),
    name: String(row.name),
    description: String(row.description || ''),
    annualPrice,
    effectiveAnnualPrice,
    currency: String(row.currency || 'NGN'),
    durationDays: Number(row.duration_days || 365),
    maxStaff: Number(row.max_staff || 3),
    maxBranches: Number(row.max_branches || 1),
    billingInterval: (['monthly', 'quarterly', 'annual'].includes(String(row.billing_interval || ''))
      ? String(row.billing_interval)
      : 'annual') as 'monthly' | 'quarterly' | 'annual',
    trialDurationDays: Number(row.trial_duration_days ?? 7),
    maxStorageMb: Number(row.max_storage_mb ?? 2048),
    restrictedModules: safeJsonParse<string[]>(row.restricted_modules_json, []),
    upgradePolicy: String(row.upgrade_policy || 'immediate_prorated'),
    downgradePolicy: String(row.downgrade_policy || 'end_of_cycle'),
    features: safeJsonParse<SaasFeatureKey[]>(row.features_json, []),
    promoDiscountPct,
    promoLabel: String(row.promo_label || ''),
    isCustom: Number(row.is_custom || 0) === 1,
    isActive: Number(row.is_active || 0) === 1,
    isArchived: Number(row.is_archived || 0) === 1,
    sortOrder: Number(row.sort_order || 0),
  };
}

export async function listSubscriptionPlans(
  db: DbClient,
  options?: { includeArchived?: boolean; includeInactive?: boolean }
): Promise<SubscriptionPlanRecord[]> {
  await ensureDefaultSubscriptionPlans(db);
  const clauses: string[] = [];
  if (!options?.includeArchived) clauses.push('is_archived = 0');
  if (!options?.includeInactive) clauses.push('is_active = 1');
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = (await db
    .prepare(`SELECT * FROM subscription_plans ${where} ORDER BY sort_order ASC, annual_price ASC`)
    .all()) as Array<Record<string, unknown>>;
  return rows.map(hydratePlanRow);
}

export async function getSubscriptionPlanByCodeOrId(
  db: DbClient,
  planCodeOrId: string
): Promise<SubscriptionPlanRecord | undefined> {
  await ensureDefaultSubscriptionPlans(db);
  const row = (await db
    .prepare(`SELECT * FROM subscription_plans WHERE code = ? OR id = ? LIMIT 1`)
    .get(planCodeOrId, planCodeOrId)) as Record<string, unknown> | undefined;
  return row ? hydratePlanRow(row) : undefined;
}

export async function evaluatePromoCode(
  db: DbClient,
  params: { promoCode?: string; planCode: string; baseAmount: number }
): Promise<{
  promoCode: string;
  discountAmount: number;
  finalAmount: number;
  offerId: string | null;
}> {
  const cleanCode = (params.promoCode || '').trim().toUpperCase();
  if (!cleanCode) {
    return { promoCode: '', discountAmount: 0, finalAmount: params.baseAmount, offerId: null };
  }

  const offer = (await db
    .prepare(`SELECT * FROM promotional_offers WHERE UPPER(code) = ? AND is_active = 1`)
    .get(cleanCode)) as Record<string, unknown> | undefined;
  if (!offer) {
    throw new DomainError(`Promotional offer code "${cleanCode}" is invalid or inactive.`, 400, 'INVALID_PROMO');
  }

  const applicable = String(offer.applicable_plan_code || '').trim();
  if (applicable && applicable !== params.planCode) {
    throw new DomainError(`Promo code "${cleanCode}" applies only to the ${applicable} plan.`, 400, 'PROMO_PLAN_MISMATCH');
  }

  const maxRedemptions = Number(offer.max_redemptions || 0);
  const redemptionsCount = Number(offer.redemptions_count || 0);
  if (maxRedemptions > 0 && redemptionsCount >= maxRedemptions) {
    throw new DomainError(`Promo code "${cleanCode}" has reached its maximum redemptions.`, 400, 'PROMO_EXHAUSTED');
  }

  const now = Date.now();
  if (offer.valid_from && new Date(String(offer.valid_from)).getTime() > now) {
    throw new DomainError(`Promo code "${cleanCode}" is not yet active.`, 400, 'PROMO_NOT_STARTED');
  }
  if (offer.valid_until && new Date(String(offer.valid_until)).getTime() < now) {
    throw new DomainError(`Promo code "${cleanCode}" has expired.`, 400, 'PROMO_EXPIRED');
  }

  const val = Number(offer.discount_value || 0);
  const discountAmount =
    offer.discount_type === 'percentage'
      ? Math.round(params.baseAmount * (Math.min(100, val) / 100) * 100) / 100
      : Math.min(params.baseAmount, val);

  return {
    promoCode: String(offer.code),
    discountAmount,
    finalAmount: Math.max(0, Math.round((params.baseAmount - discountAmount) * 100) / 100),
    offerId: String(offer.id),
  };
}

export async function createOrUpdatePlan(
  db: DbClient,
  input: {
    id?: string;
    code: string;
    name: string;
    description?: string;
    annualPrice: number;
    currency?: string;
    durationDays?: number;
    maxStaff: number;
    maxBranches: number;
    billingInterval?: 'monthly' | 'quarterly' | 'annual';
    trialDurationDays?: number;
    maxStorageMb?: number;
    restrictedModules?: string[];
    upgradePolicy?: string;
    downgradePolicy?: string;
    features: string[];
    promoDiscountPct?: number;
    promoLabel?: string;
    isCustom?: boolean;
    isActive?: boolean;
    isArchived?: boolean;
    sortOrder?: number;
  }
): Promise<SubscriptionPlanRecord> {
  await ensureDefaultSubscriptionPlans(db);
  const cleanCode = input.code.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_');
  if (!cleanCode || !input.name.trim()) {
    throw new DomainError('Plan code and name are required.', 400);
  }
  if (input.annualPrice < 0 || input.maxStaff < 1 || input.maxBranches < 1) {
    throw new DomainError('Annual price must be >= 0 and staff/branch limits must be >= 1.', 400);
  }

  const existing = (await db
    .prepare(`SELECT * FROM subscription_plans WHERE id = ? OR code = ? LIMIT 1`)
    .get(input.id || '', cleanCode)) as Record<string, unknown> | undefined;

  const now = nowIso();
  const planId = existing ? String(existing.id) : newId('plan');

  if (existing) {
    await db
      .prepare(
        `UPDATE subscription_plans
         SET name = ?, description = ?, annual_price = ?, currency = ?, duration_days = ?,
             max_staff = ?, max_branches = ?, billing_interval = ?, trial_duration_days = ?,
             max_storage_mb = ?, restricted_modules_json = ?, upgrade_policy = ?, downgrade_policy = ?,
             features_json = ?, promo_discount_pct = ?,
             promo_label = ?, is_custom = ?, is_active = ?, is_archived = ?, sort_order = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        input.name.trim(),
        String(input.description ?? existing.description ?? ''),
        Number(input.annualPrice),
        String(input.currency || existing.currency || 'NGN').toUpperCase(),
        Number(input.durationDays ?? existing.duration_days ?? 365),
        Number(input.maxStaff),
        Number(input.maxBranches),
        String(input.billingInterval || existing.billing_interval || 'annual'),
        Number(input.trialDurationDays ?? existing.trial_duration_days ?? 7),
        Number(input.maxStorageMb ?? existing.max_storage_mb ?? 2048),
        JSON.stringify(input.restrictedModules ?? safeJsonParse<string[]>(existing.restricted_modules_json, [])),
        String(input.upgradePolicy || existing.upgrade_policy || 'immediate_prorated'),
        String(input.downgradePolicy || existing.downgrade_policy || 'end_of_cycle'),
        JSON.stringify(input.features),
        Number(input.promoDiscountPct ?? existing.promo_discount_pct ?? 0),
        String(input.promoLabel ?? existing.promo_label ?? ''),
        input.isCustom !== undefined ? (input.isCustom ? 1 : 0) : Number(existing.is_custom || 0),
        input.isActive !== undefined ? (input.isActive ? 1 : 0) : Number(existing.is_active ?? 1),
        input.isArchived !== undefined ? (input.isArchived ? 1 : 0) : Number(existing.is_archived || 0),
        Number(input.sortOrder ?? existing.sort_order ?? 10),
        now,
        planId
      );
  } else {
    await db
      .prepare(
        `INSERT INTO subscription_plans
         (id, code, name, description, annual_price, currency, duration_days, max_staff, max_branches,
          billing_interval, trial_duration_days, max_storage_mb, restricted_modules_json, upgrade_policy, downgrade_policy,
          features_json, promo_discount_pct, promo_label, is_custom, is_active, is_archived, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        planId,
        cleanCode,
        input.name.trim(),
        String(input.description || ''),
        Number(input.annualPrice),
        String(input.currency || 'NGN').toUpperCase(),
        Number(input.durationDays || 365),
        Number(input.maxStaff),
        Number(input.maxBranches),
        String(input.billingInterval || 'annual'),
        Number(input.trialDurationDays ?? 7),
        Number(input.maxStorageMb ?? 2048),
        JSON.stringify(input.restrictedModules ?? []),
        String(input.upgradePolicy || 'immediate_prorated'),
        String(input.downgradePolicy || 'end_of_cycle'),
        JSON.stringify(input.features),
        Number(input.promoDiscountPct || 0),
        String(input.promoLabel || ''),
        input.isCustom ? 1 : 0,
        input.isActive === false ? 0 : 1,
        input.isArchived ? 1 : 0,
        Number(input.sortOrder || 10),
        now,
        now
      );
  }

  const saved = (await db.prepare(`SELECT * FROM subscription_plans WHERE id = ?`).get(planId)) as Record<string, unknown>;
  return hydratePlanRow(saved);
}
