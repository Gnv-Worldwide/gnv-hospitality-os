import crypto from 'node:crypto';
import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withPlatformAdminTransaction, withTenantTransaction, withTransaction } from '@/lib/db/client';
import { AuthError } from '@/lib/auth/errors';
import { decryptSecret, encryptSecret, maskSecret } from '@/lib/auth/crypto';
import { recordAuditLog } from '@/lib/domain/audit';
import { getPublicBrandBaseUrl } from '@/lib/brand/assets';
import { getPaymentGatewayAdapter, type GatewayProviderId } from '@/lib/payments/providers';
import {
  assertGatewayActiveOrThrow,
  getCentralizedGatewayControlState,
} from '@/lib/payments/gateway-control';
import { DomainError, generateRef, safeJsonParse } from '@/lib/utils/format';
import { issueOrUpdateLicenceForSubscription, LicenceStatus } from './licensing';
import {
  deliverDeferredSubscriptionNotice,
  dispatchSubscriptionNotification,
  type DeferredSubscriptionNotice,
} from './notifications';
import {
  ensureDefaultSubscriptionPlans,
  evaluatePromoCode,
  getSubscriptionPlanByCodeOrId,
  SaasFeatureKey,
} from './plans';

export type SubscriptionStatus =
  | 'pending_payment'
  | 'active'
  | 'expiring_soon'
  | 'grace_period'
  | 'expired'
  | 'suspended'
  | 'cancelled';

export interface PlatformBankConfig {
  companyName: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
  swiftCode: string;
  instructions: string;
  supportEmail: string;
  supportPhone: string;
  defaultGraceDays: number;
}

const DEFAULT_PLATFORM_SETTINGS: PlatformBankConfig = {
  companyName: 'GNV WORLDWIDE LIMITED',
  bankName: process.env.GNV_BANK_NAME || 'UBA (United Bank for Africa)',
  accountName: process.env.GNV_BANK_ACCOUNT_NAME || 'GNV WORLDWIDE LIMITED',
  accountNumber: process.env.GNV_BANK_ACCOUNT_NUMBER || '1032106454',
  swiftCode: process.env.GNV_BANK_SWIFT_CODE || 'UNAFNGLA',
  instructions:
    'Transfer the exact annual invoice total to GNV WORLDWIDE LIMITED (UBA: 1032106454 • SWIFT: UNAFNGLA) and include your Payment Reference. Submit your transfer details below for Super Admin verification.',
  supportEmail: process.env.EMAIL_SUPPORT || process.env.GNV_SUPPORT_EMAIL || 'support@hospitalityos.ng',
  supportPhone: process.env.GNV_SUPPORT_PHONE || '+234 9100788490',
  defaultGraceDays: 7,
};

/**
 * Adds whole calendar years while preserving valid leap-day behavior
 * (e.g. 2028-02-29 + 1 year => 2029-02-28 rather than overflowing to March 1).
 */
export function addCalendarYears(baseDate: Date | string, years = 1): Date {
  const d = typeof baseDate === 'string' ? new Date(baseDate) : new Date(baseDate.getTime());
  const targetYear = d.getUTCFullYear() + years;
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  const candidate = new Date(Date.UTC(targetYear, month, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  if (candidate.getUTCMonth() !== month) {
    // Leap day overflow (Feb 29 -> Mar 1): step back to last day of target month (Feb 28)
    return new Date(Date.UTC(targetYear, month + 1, 0, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  }
  return candidate;
}

export function addDays(baseDate: Date | string, days: number): Date {
  const d = typeof baseDate === 'string' ? new Date(baseDate) : new Date(baseDate.getTime());
  return new Date(d.getTime() + days * 86_400_000);
}

export const TRIAL_DURATION_DAYS = 7;
export const MAX_AUTO_DUPLICATE_TRIALS = 2;
const SEEDED_DEMO_BUSINESS_IDS = new Set(['biz_aurelia', 'biz_velvet', 'biz_lagos_spice']);

export function canonicalizeTrialEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) return trimmed;
  let local = trimmed.slice(0, atIdx);
  let domain = trimmed.slice(atIdx + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') {
    const plusIdx = local.indexOf('+');
    if (plusIdx > 0) local = local.slice(0, plusIdx);
    local = local.replace(/\./g, '');
  } else {
    const plusIdx = local.indexOf('+');
    if (plusIdx > 0) local = local.slice(0, plusIdx);
  }
  return `${local}@${domain}`;
}

export function normalizeTrialPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('2340') && digits.length === 14) return `0${digits.slice(4)}`;
  if (digits.startsWith('234') && digits.length === 13) return `0${digits.slice(3)}`;
  return digits;
}

export function buildTrialBusinessFingerprint(businessName: string, city?: string): string {
  const cleanName = businessName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const cleanCity = (city || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return `${cleanName}:${cleanCity}`;
}

export function formatRemainingTrialTime(expiresAt: string | null): {
  remainingMs: number;
  remainingDays: number;
  remainingHours: number;
  remainingMinutes: number;
  remainingLabel: string;
} {
  if (!expiresAt) {
    return {
      remainingMs: 0,
      remainingDays: 0,
      remainingHours: 0,
      remainingMinutes: 0,
      remainingLabel: 'Pending verification',
    };
  }
  const diffMs = new Date(expiresAt).getTime() - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) {
    return {
      remainingMs: 0,
      remainingDays: 0,
      remainingHours: 0,
      remainingMinutes: 0,
      remainingLabel: 'Expired',
    };
  }
  const totalMinutes = Math.floor(diffMs / 60_000);
  const remainingDays = Math.ceil(diffMs / 86_400_000);
  const wholeDays = Math.floor(diffMs / 86_400_000);
  const remainingHours = Math.floor((diffMs % 86_400_000) / 3_600_000);
  const remainingMinutes = Math.max(0, totalMinutes % 60);
  const remainingLabel =
    wholeDays >= 1
      ? `${wholeDays}d ${remainingHours}h remaining`
      : remainingHours >= 1
      ? `${remainingHours}h ${remainingMinutes}m remaining`
      : `${Math.max(1, remainingMinutes)}m remaining`;
  return {
    remainingMs: diffMs,
    remainingDays,
    remainingHours,
    remainingMinutes,
    remainingLabel,
  };
}

export interface TrialAbuseAssessment {
  priorClaimsCount: number;
  matchedBy: string[];
  reviewStatus: 'clear' | 'flagged_duplicate' | 'rejected';
  allowAutoTrial: boolean;
  reason: string;
}

export async function assessTrialEligibilityForRegistration(
  db: DbClient,
  params: {
    businessId: string;
    ownerEmail: string;
    ownerPhone?: string;
    businessName: string;
    city?: string;
  }
): Promise<TrialAbuseAssessment> {
  const emailCanon = canonicalizeTrialEmail(params.ownerEmail);
  const phoneNorm = normalizeTrialPhone(params.ownerPhone || '');
  const fp = buildTrialBusinessFingerprint(params.businessName, params.city);

  const conditions: string[] = [];
  const args: unknown[] = [params.businessId];
  if (emailCanon) {
    conditions.push('owner_email_canonical = ?');
    args.push(emailCanon);
  }
  if (phoneNorm && phoneNorm.length >= 7) {
    conditions.push('owner_phone_normalized = ?');
    args.push(phoneNorm);
  }
  if (fp && fp !== ':') {
    conditions.push('business_fingerprint = ?');
    args.push(fp);
  }

  if (conditions.length === 0) {
    return {
      priorClaimsCount: 0,
      matchedBy: [],
      reviewStatus: 'clear',
      allowAutoTrial: true,
      reason: '',
    };
  }

  const matches = (await db
    .prepare(
      `SELECT id, business_id, owner_email_canonical, owner_phone_normalized, business_fingerprint
       FROM trial_claims
       WHERE business_id <> ? AND (${conditions.join(' OR ')})`
    )
    .all(...args)) as Array<Record<string, unknown>>;

  const priorClaimsCount = matches.length;
  if (priorClaimsCount === 0) {
    return {
      priorClaimsCount: 0,
      matchedBy: [],
      reviewStatus: 'clear',
      allowAutoTrial: true,
      reason: '',
    };
  }

  const matchedBy = new Set<string>();
  let sameBusinessIdentityCount = 0;
  for (const m of matches) {
    if (emailCanon && String(m.owner_email_canonical) === emailCanon) matchedBy.add('email');
    if (phoneNorm && String(m.owner_phone_normalized) === phoneNorm) matchedBy.add('phone');
    if (fp && String(m.business_fingerprint) === fp) {
      matchedBy.add('business_identity');
      sameBusinessIdentityCount += 1;
    }
  }
  const matchList = Array.from(matchedBy);

  // Never allow the exact same property name+city to claim a second trial
  if (sameBusinessIdentityCount >= 1 || priorClaimsCount >= MAX_AUTO_DUPLICATE_TRIALS) {
    return {
      priorClaimsCount,
      matchedBy: matchList,
      reviewStatus: 'rejected',
      allowAutoTrial: false,
      reason:
        sameBusinessIdentityCount >= 1
          ? `Automatic free trial paused: this business identity (${matchList.join(', ')}) has already claimed a trial.`
          : `Automatic free trial paused: ${priorClaimsCount} prior trial claims matched (${matchList.join(', ')}). Super Admin review or annual plan payment is required.`,
    };
  }

  return {
    priorClaimsCount,
    matchedBy: matchList,
    reviewStatus: 'flagged_duplicate',
    allowAutoTrial: true,
    reason: `Matching owner/property signal detected (${priorClaimsCount} prior claim(s) via ${matchList.join(', ')}). Allowed for multi-property onboarding and flagged for GNV review.`,
  };
}

export async function getPlatformBankConfig(db: DbClient): Promise<PlatformBankConfig> {
  if (db.dialect === 'postgres' && !db.rlsContext) {
    const { withPlatformAdminTransaction } = await import('@/lib/db/client');
    return withPlatformAdminTransaction('gnv_platform_config', (tx) => getPlatformBankConfig(tx));
  }
  const row = (await db
    .prepare(`SELECT value_json FROM platform_settings WHERE key = 'gnv_billing_config'`)
    .get()) as { value_json: string } | undefined;
  const saved = row ? safeJsonParse<Partial<PlatformBankConfig>>(row.value_json, {}) : {};
  return { ...DEFAULT_PLATFORM_SETTINGS, ...saved };
}

export async function updatePlatformBankConfig(
  db: DbClient,
  config: Partial<PlatformBankConfig>,
  actorUserId: string,
  actorName: string
): Promise<PlatformBankConfig> {
  const current = await getPlatformBankConfig(db);
  const next: PlatformBankConfig = {
    companyName: String(config.companyName ?? current.companyName).trim(),
    bankName: String(config.bankName ?? current.bankName).trim(),
    accountName: String(config.accountName ?? current.accountName).trim(),
    accountNumber: String(config.accountNumber ?? current.accountNumber).trim(),
    swiftCode: String(config.swiftCode ?? current.swiftCode).trim().toUpperCase(),
    instructions: String(config.instructions ?? current.instructions).trim(),
    supportEmail: String(config.supportEmail ?? current.supportEmail).trim(),
    supportPhone: String(config.supportPhone ?? current.supportPhone).trim(),
    defaultGraceDays: Math.max(0, Math.min(30, Number(config.defaultGraceDays ?? current.defaultGraceDays))),
  };
  const now = nowIso();
  const existing = await db.prepare(`SELECT key FROM platform_settings WHERE key = 'gnv_billing_config'`).get();
  if (existing) {
    await db
      .prepare(`UPDATE platform_settings SET value_json = ?, updated_by_user_id = ?, updated_at = ? WHERE key = 'gnv_billing_config'`)
      .run(JSON.stringify(next), actorUserId, now);
  } else {
    await db
      .prepare(`INSERT INTO platform_settings (key, value_json, updated_by_user_id, updated_at) VALUES ('gnv_billing_config', ?, ?, ?)`)
      .run(JSON.stringify(next), actorUserId, now);
  }

  await recordAuditLog(db, {
    businessId: null,
    actorUserId,
    actorName,
    action: 'platform_billing_settings_updated',
    entityType: 'platform_settings',
    entityId: 'gnv_billing_config',
    previousValue: current,
    newValue: next,
  });

  return next;
}

interface StoredPlatformGatewayEntry {
  provider: GatewayProviderId;
  mode: 'test' | 'live';
  publicKey: string;
  secretKeyEncrypted: string;
  encryptionKeyEncrypted?: string;
  webhookSecretEncrypted: string;
  connectionStatus: string;
  lastVerifiedAt?: string;
}

type StoredPlatformGatewaysMap = Partial<Record<GatewayProviderId, StoredPlatformGatewayEntry>>;

async function getStoredPlatformGatewaysMap(db: DbClient): Promise<StoredPlatformGatewaysMap> {
  if (db.dialect === 'postgres' && db.rlsContext !== 'platform') {
    const { withPlatformAdminTransaction } = await import('@/lib/db/client');
    return withPlatformAdminTransaction('gnv_platform_config', (tx) => getStoredPlatformGatewaysMap(tx));
  }
  const row = (await db
    .prepare(`SELECT value_json FROM platform_settings WHERE key = 'gnv_gateway_config'`)
    .get()) as { value_json: string } | undefined;
  return row ? safeJsonParse<StoredPlatformGatewaysMap>(row.value_json, {}) : {};
}

export async function resolvePlatformGatewayCredentials(
  db: DbClient,
  provider: GatewayProviderId = 'paystack'
): Promise<{
  publicKey: string;
  secretKey: string;
  webhookSecret: string;
  mode: 'test' | 'live';
  hasModeMismatch: boolean;
  source: 'env' | 'platform_settings' | 'none';
}> {
  await assertGatewayActiveOrThrow(db, provider, { channel: 'gnv_subscription_credentials' });

  const stored = (await getStoredPlatformGatewaysMap(db))[provider];
  const dbSecret = decryptSecret(stored?.secretKeyEncrypted);
  const dbWebhook = decryptSecret(stored?.webhookSecretEncrypted);
  const dbPublic = stored?.publicKey || '';

  const envSecret =
    provider === 'paystack'
      ? process.env.GNV_PAYSTACK_SECRET_KEY || ''
      : process.env.GNV_FLUTTERWAVE_SECRET_KEY || '';
  const envPublic =
    provider === 'paystack'
      ? process.env.GNV_PAYSTACK_PUBLIC_KEY || process.env.NEXT_PUBLIC_GNV_PAYSTACK_PUBLIC_KEY || ''
      : process.env.GNV_FLUTTERWAVE_PUBLIC_KEY || '';
  const envWebhook =
    provider === 'paystack'
      ? process.env.GNV_PAYSTACK_WEBHOOK_SECRET || ''
      : process.env.GNV_FLUTTERWAVE_WEBHOOK_HASH || '';

  const secretKey = dbSecret || envSecret;
  const publicKey = dbPublic || envPublic;
  const rawWebhookSecret = dbWebhook || envWebhook;
  // Paystack signs webhooks with the account secret key; ignore accidental Stripe-style placeholders in production.
  const sanitizedWebhook =
    provider === 'paystack' && process.env.NODE_ENV === 'production' && rawWebhookSecret.startsWith('whsec_')
      ? ''
      : rawWebhookSecret;
  const webhookSecret = provider === 'paystack' ? sanitizedWebhook || secretKey : rawWebhookSecret;

  const secretIsLive =
    provider === 'paystack'
      ? secretKey.startsWith('sk_live_')
      : Boolean(secretKey && !secretKey.includes('_TEST') && !secretKey.includes('demo') && !secretKey.includes('sandbox'));
  const publicIsLive =
    provider === 'paystack'
      ? publicKey.startsWith('pk_live_')
      : Boolean(publicKey && !publicKey.includes('_TEST'));
  const hasModeMismatch =
    provider === 'paystack'
      ? Boolean(secretKey && publicKey) &&
        ((secretKey.startsWith('sk_live_') && publicKey.startsWith('pk_test_')) ||
          (secretKey.startsWith('sk_test_') && publicKey.startsWith('pk_live_')))
      : Boolean(secretKey && publicKey) && secretIsLive !== publicIsLive;
  const isLive = secretKey ? secretIsLive : publicIsLive;

  const resolvedMode: 'test' | 'live' =
    stored?.mode && !(stored.mode === 'test' && isLive) && !(stored.mode === 'live' && !secretIsLive)
      ? stored.mode
      : isLive
        ? 'live'
        : 'test';

  return {
    publicKey: hasModeMismatch ? '' : publicKey,
    secretKey: hasModeMismatch ? '' : secretKey,
    webhookSecret: hasModeMismatch ? '' : webhookSecret,
    mode: resolvedMode,
    hasModeMismatch,
    source: dbSecret ? 'platform_settings' : envSecret ? 'env' : 'none',
  };
}

export async function savePlatformGatewayConfig(
  db: DbClient,
  params: {
    provider: GatewayProviderId;
    mode: 'test' | 'live';
    publicKey: string;
    secretKey?: string;
    webhookSecret?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  await assertGatewayActiveOrThrow(db, params.provider, {
    channel: 'gnv_platform_gateway_config',
    actorUserId: params.actorUserId,
    actorName: params.actorName,
  });
  const existingMap = await getStoredPlatformGatewaysMap(db);
  const prev = existingMap[params.provider];
  const resolvedPublic = params.publicKey.trim() || prev?.publicKey || '';
  const resolvedSecret = params.secretKey?.trim() || decryptSecret(prev?.secretKeyEncrypted);
  const resolvedWebhook = params.webhookSecret?.trim() || decryptSecret(prev?.webhookSecretEncrypted);

  if (!resolvedPublic || !resolvedSecret) {
    throw new DomainError(
      `Both ${params.provider.toUpperCase()} Public Key and Secret Key are required for GNV subscription billing.`,
      400
    );
  }

  const adapter = getPaymentGatewayAdapter(params.provider);
  const validation = await adapter.validateCredentials({
    provider: params.provider,
    mode: params.mode,
    publicKey: resolvedPublic,
    secretKey: resolvedSecret,
  });

  if (!validation.valid) {
    throw new DomainError(validation.message, 400, 'INVALID_GATEWAY_CREDENTIALS');
  }

  const now = nowIso();
  const nextMap: StoredPlatformGatewaysMap = {
    ...existingMap,
    [params.provider]: {
      provider: params.provider,
      mode: params.mode,
      publicKey: resolvedPublic,
      secretKeyEncrypted: encryptSecret(resolvedSecret),
      webhookSecretEncrypted: resolvedWebhook ? encryptSecret(resolvedWebhook) : '',
      connectionStatus: validation.connectionStatus,
      lastVerifiedAt: now,
    },
  };

  const existingRow = await db.prepare(`SELECT key FROM platform_settings WHERE key = 'gnv_gateway_config'`).get();
  if (existingRow) {
    await db
      .prepare(`UPDATE platform_settings SET value_json = ?, updated_by_user_id = ?, updated_at = ? WHERE key = 'gnv_gateway_config'`)
      .run(JSON.stringify(nextMap), params.actorUserId, now);
  } else {
    await db
      .prepare(`INSERT INTO platform_settings (key, value_json, updated_by_user_id, updated_at) VALUES ('gnv_gateway_config', ?, ?, ?)`)
      .run(JSON.stringify(nextMap), params.actorUserId, now);
  }

  await recordAuditLog(db, {
    businessId: null,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'platform_subscription_gateway_updated',
    entityType: 'platform_settings',
    entityId: `gnv_gateway_config:${params.provider}`,
    newValue: {
      provider: params.provider,
      mode: params.mode,
      publicKey: resolvedPublic,
      secretMask: maskSecret(resolvedSecret),
      connectionStatus: validation.connectionStatus,
    },
  });

  return validation;
}

export async function getPlatformGatewayPublicStatus(db: DbClient) {
  const [ps, control] = await Promise.all([
    resolvePlatformGatewayCredentials(db, 'paystack'),
    getCentralizedGatewayControlState(db),
  ]);
  const storedFlw = control.flutterwave.enabled
    ? await resolvePlatformGatewayCredentials(db, 'flutterwave')
    : null;
  return {
    paystack: {
      integrated: true,
      enabled: true,
      status: 'active' as const,
      configuredLive: Boolean(ps.secretKey && !ps.secretKey.includes('demo')),
      hasSecretKey: Boolean(ps.secretKey),
      secretMask: maskSecret(ps.secretKey),
      mode: ps.mode,
      publicKey: ps.publicKey,
      source: ps.source,
    },
    flutterwave: {
      integrated: true,
      enabled: control.flutterwave.enabled,
      status: control.flutterwave.status,
      customerAccessible: control.flutterwave.customerAccessible,
      webhookProcessingEnabled: control.flutterwave.webhookProcessingEnabled,
      configuredLive: Boolean(storedFlw?.secretKey && !storedFlw.secretKey.includes('demo')),
      hasSecretKey: control.flutterwave.credentialsConfigured,
      secretMask: storedFlw ? maskSecret(storedFlw.secretKey) : '',
      mode: storedFlw?.mode || control.flutterwave.mode,
      publicKey: storedFlw?.publicKey || '',
      notice: control.flutterwave.notice,
    },
    control,
  };
}

export const ONBOARDING_CHECKLIST_DEFINITION: Array<{
  stepKey: string;
  title: string;
  tab: string;
}> = [
  { stepKey: 'profile', title: 'Business Profile & Branding Setup', tab: 'settings' },
  { stepKey: 'subscription', title: 'GNV Subscription & Licence Activation', tab: 'subscription' },
  { stepKey: 'payment_config', title: 'Customer Payment Gateway & Bank Account Setup', tab: 'payment-settings' },
  { stepKey: 'catalog_rooms', title: 'Rooms, Tables & Product Catalog Setup', tab: 'inventory' },
  { stepKey: 'staff', title: 'Staff Accounts & Role Assignment', tab: 'employees' },
  { stepKey: 'departments', title: 'Department Structure Configuration', tab: 'departments' },
  { stepKey: 'operations', title: 'Operational Cutoff, Shifts & Loss Prevention', tab: 'cashiers' },
  { stepKey: 'customer_portal', title: 'Public Storefront & QR Ordering Readiness', tab: 'inventory' },
];

export async function initializeOnboardingChecklist(db: DbClient, businessId: string): Promise<void> {
  const existing = (await db
    .prepare(`SELECT step_key FROM business_onboarding_steps WHERE business_id = ?`)
    .all(businessId)) as Array<{ step_key: string }>;
  const existingSet = new Set(existing.map((r) => r.step_key));
  const missing = ONBOARDING_CHECKLIST_DEFINITION.filter((step) => !existingSet.has(step.stepKey));
  if (missing.length === 0) return;

  const placeholders = missing.map(() => `(?, ?, ?, ?, 0)`).join(', ');
  const args: unknown[] = [];
  for (const step of missing) {
    args.push(newId('obd'), businessId, step.stepKey, step.title);
  }
  await db
    .prepare(
      `INSERT INTO business_onboarding_steps (id, business_id, step_key, title, is_completed)
       VALUES ${placeholders}`
    )
    .run(...args);
}

export async function computeOnboardingProgress(db: DbClient, businessId: string) {
  await initializeOnboardingChecklist(db, businessId);
  const [profile, sub, payCfg, banks, rooms, products, billableStaffCount, depts, shifts, savedSteps] = await Promise.all([
    db.prepare(`SELECT description, phone, email FROM business_profiles WHERE business_id = ?`).get(businessId) as Promise<Record<string, unknown> | undefined>,
    db.prepare(`SELECT status, is_trial FROM subscriptions WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`).get(businessId) as Promise<{ status: string; is_trial: number } | undefined>,
    db.prepare(`SELECT COUNT(*) AS cnt FROM payment_provider_configs WHERE business_id = ? AND is_enabled = 1`).get(businessId) as Promise<{ cnt: number }>,
    db.prepare(`SELECT COUNT(*) AS cnt FROM business_bank_accounts WHERE business_id = ? AND is_active = 1`).get(businessId) as Promise<{ cnt: number }>,
    db.prepare(`SELECT COUNT(*) AS cnt FROM rooms WHERE business_id = ?`).get(businessId) as Promise<{ cnt: number }>,
    db.prepare(`SELECT COUNT(*) AS cnt FROM products WHERE business_id = ? AND is_active = 1`).get(businessId) as Promise<{ cnt: number }>,
    countBillableActiveStaff(db, businessId),
    db.prepare(`SELECT COUNT(*) AS cnt FROM departments WHERE business_id = ? AND is_active = 1`).get(businessId) as Promise<{ cnt: number }>,
    db.prepare(`SELECT COUNT(*) AS cnt FROM shifts WHERE business_id = ?`).get(businessId) as Promise<{ cnt: number }>,
    db.prepare(`SELECT step_key, is_completed, completed_at FROM business_onboarding_steps WHERE business_id = ?`).all(businessId) as Promise<Array<{ step_key: string; is_completed: number; completed_at: string | null }>>,
  ]);

  const savedMap = new Map(savedSteps.map((s) => [s.step_key, s]));
  const subActive = Boolean(sub && ['active', 'expiring_soon', 'grace_period'].includes(sub.status));

  const autoCompleted: Record<string, boolean> = {
    profile: Boolean(profile && (String(profile.phone || '').trim() || String(profile.description || '').trim())),
    subscription: subActive,
    payment_config: Number(payCfg.cnt) > 0 || Number(banks.cnt) > 0,
    catalog_rooms: Number(rooms.cnt) > 0 || Number(products.cnt) > 0,
    staff: billableStaffCount >= 1,
    departments: Number(depts.cnt) >= 1,
    operations: Number(shifts.cnt) > 0,
    customer_portal: Number(products.cnt) > 0 || Number(rooms.cnt) > 0,
  };

  const steps = ONBOARDING_CHECKLIST_DEFINITION.map((def) => {
    const manual = savedMap.get(def.stepKey);
    const completed = Boolean(autoCompleted[def.stepKey] || Number(manual?.is_completed || 0) === 1);
    return {
      stepKey: def.stepKey,
      title: def.title,
      tab: def.tab,
      completed,
      completedAt: manual?.completed_at || null,
    };
  });

  const completedCount = steps.filter((s) => s.completed).length;
  return {
    steps,
    completedCount,
    totalCount: steps.length,
    percent: Math.round((completedCount / steps.length) * 100),
  };
}

/**
 * Backfills seeded demo businesses cleanly while ensuring any unprovisioned real tenant
 * fails closed to `pending_payment` rather than silently receiving a free subscription or trial.
 */
export async function ensureBusinessSubscriptionInitialized(
  db: DbClient,
  businessId: string
): Promise<Record<string, unknown>> {
  await ensureDefaultSubscriptionPlans(db);
  const existing = (await db
    .prepare(`SELECT * FROM subscriptions WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
    .get(businessId)) as Record<string, unknown> | undefined;
  if (existing) return existing;

  const isSeededDemo = SEEDED_DEMO_BUSINESS_IDS.has(businessId);
  const plan = (await getSubscriptionPlanByCodeOrId(db, isSeededDemo ? 'enterprise' : 'essential'))!;
  const now = new Date();
  const startsAt = now.toISOString();
  const expiresAt = isSeededDemo ? addCalendarYears(now, 1).toISOString() : null;
  const graceEndsAt = expiresAt ? addDays(expiresAt, 7).toISOString() : null;
  const initialStatus: SubscriptionStatus = isSeededDemo ? 'active' : 'pending_payment';
  const subId = newId('sub');

  await db
    .prepare(
      `INSERT INTO subscriptions
       (id, business_id, plan_id, plan_code, plan_name, status, is_trial, annual_price, currency,
        max_staff, max_branches, features_json, starts_at, expires_at, grace_period_days, grace_ends_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 7, ?, ?, ?)`
    )
    .run(
      subId,
      businessId,
      plan.id,
      plan.code,
      plan.name,
      initialStatus,
      plan.annualPrice,
      plan.currency,
      plan.maxStaff,
      plan.maxBranches,
      JSON.stringify(plan.features),
      isSeededDemo ? startsAt : null,
      expiresAt,
      graceEndsAt,
      startsAt,
      startsAt
    );

  await issueOrUpdateLicenceForSubscription(db, {
    businessId,
    subscriptionId: subId,
    planName: plan.name,
    expiresAt,
    status: isSeededDemo ? 'active' : 'pending',
    authorizedStaff: plan.maxStaff,
    authorizedBranches: plan.maxBranches,
    features: plan.features,
    notes: isSeededDemo
      ? 'Provisioned during platform SaaS demo baseline'
      : 'Fail-closed pending_payment initialization for unprovisioned subscription',
  });

  await initializeOnboardingChecklist(db, businessId);
  return (await db.prepare(`SELECT * FROM subscriptions WHERE id = ?`).get(subId)) as Record<string, unknown>;
}

/**
 * Atomically activates a business's single 7-day Enterprise free trial using server-side UTC time.
 * Safe against double invocation, concurrent requests, repeat resets, and never converts paid plans.
 */
export async function activateEligibleSevenDayTrial(
  db: DbClient,
  params: {
    businessId: string;
    ownerUserId?: string | null;
    actorName?: string;
    ownerEmail?: string;
    ownerPhone?: string;
    businessName?: string;
    city?: string;
    deferExternalDispatch?: boolean;
  }
): Promise<{
  activated: boolean;
  alreadyConsumed: boolean;
  blockedForAbuse?: boolean;
  reviewStatus: string;
  subscriptionId: string | null;
  licenceNumber: string | null;
  trialStartedAt: string | null;
  trialEndsAt: string | null;
  deferredNotice: DeferredSubscriptionNotice | null;
}> {
  await ensureDefaultSubscriptionPlans(db);

  const biz = (await db
    .prepare(
      `SELECT b.id, b.name, b.trial_eligible, b.trial_started_at, b.trial_ends_at, b.trial_consumed_at,
              b.trial_review_status, b.owner_email_canonical, b.owner_phone_normalized,
              bp.email AS profile_email, bp.phone AS profile_phone, br.city AS primary_city
       FROM businesses b
       LEFT JOIN business_profiles bp ON bp.business_id = b.id
       LEFT JOIN branches br ON br.business_id = b.id AND br.is_primary = 1
       WHERE b.id = ?`
    )
    .get(params.businessId)) as Record<string, unknown> | undefined;

  if (!biz) {
    return {
      activated: false,
      alreadyConsumed: false,
      reviewStatus: 'none',
      subscriptionId: null,
      licenceNumber: null,
      trialStartedAt: null,
      trialEndsAt: null,
      deferredNotice: null,
    };
  }

  const sub = (await db
    .prepare(`SELECT * FROM subscriptions WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
    .get(params.businessId)) as Record<string, unknown> | undefined;

  // Never overwrite an active/expired paid non-trial subscription with a trial
  if (sub && Number(sub.is_trial || 0) === 0) {
    return {
      activated: false,
      alreadyConsumed: true,
      reviewStatus: String(biz.trial_review_status || 'none'),
      subscriptionId: String(sub.id),
      licenceNumber: null,
      trialStartedAt: biz.trial_started_at ? String(biz.trial_started_at) : null,
      trialEndsAt: biz.trial_ends_at ? String(biz.trial_ends_at) : null,
      deferredNotice: null,
    };
  }

  if (biz.trial_consumed_at || Number(biz.trial_eligible ?? 1) !== 1) {
    return {
      activated: false,
      alreadyConsumed: true,
      reviewStatus: String(biz.trial_review_status || 'none'),
      subscriptionId: sub ? String(sub.id) : null,
      licenceNumber: null,
      trialStartedAt: biz.trial_started_at ? String(biz.trial_started_at) : null,
      trialEndsAt: biz.trial_ends_at ? String(biz.trial_ends_at) : null,
      deferredNotice: null,
    };
  }

  const ownerEmail = params.ownerEmail || String(biz.profile_email || '');
  const ownerPhone = params.ownerPhone || String(biz.profile_phone || '');
  const businessName = params.businessName || String(biz.name || '');
  const city = params.city || String(biz.primary_city || '');
  const emailCanon = String(biz.owner_email_canonical || '') || canonicalizeTrialEmail(ownerEmail);
  const phoneNorm = String(biz.owner_phone_normalized || '') || normalizeTrialPhone(ownerPhone);
  const fp = buildTrialBusinessFingerprint(businessName, city);

  const assessment = await assessTrialEligibilityForRegistration(db, {
    businessId: params.businessId,
    ownerEmail,
    ownerPhone,
    businessName,
    city,
  });

  const now = new Date();
  const nowStr = now.toISOString();

  if (!assessment.allowAutoTrial) {
    await db
      .prepare(
        `UPDATE businesses
         SET trial_eligible = 0, trial_review_status = 'flagged_duplicate', trial_review_reason = ?,
             owner_email_canonical = ?, owner_phone_normalized = ?, updated_at = ?
         WHERE id = ? AND trial_consumed_at IS NULL`
      )
      .run(assessment.reason, emailCanon, phoneNorm, nowStr, params.businessId);

    const essentialPlan = (await getSubscriptionPlanByCodeOrId(db, 'essential'))!;
    if (sub) {
      await db
        .prepare(
          `UPDATE subscriptions
           SET plan_id = ?, plan_code = ?, plan_name = ?, status = 'pending_payment', is_trial = 0,
               annual_price = ?, max_staff = ?, max_branches = ?, features_json = ?,
               starts_at = NULL, expires_at = NULL, grace_period_days = 7, grace_ends_at = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(
          essentialPlan.id,
          essentialPlan.code,
          essentialPlan.name,
          essentialPlan.effectiveAnnualPrice,
          essentialPlan.maxStaff,
          essentialPlan.maxBranches,
          JSON.stringify(essentialPlan.features),
          nowStr,
          String(sub.id)
        );
    }

    await recordAuditLog(db, {
      businessId: params.businessId,
      actorUserId: params.ownerUserId ?? null,
      actorName: params.actorName || businessName || 'Registration System',
      action: 'trial_duplicate_blocked_excessive',
      entityType: 'business',
      entityId: params.businessId,
      newValue: {
        priorClaimsCount: assessment.priorClaimsCount,
        matchedBy: assessment.matchedBy,
        reason: assessment.reason,
      },
    });

    const deferredNotice = await dispatchSubscriptionNotification(db, {
      businessId: params.businessId,
      subscriptionId: sub ? String(sub.id) : null,
      milestone: 'trial_duplicate_flagged',
      title: `Action Required: Select an Annual Plan for ${businessName}`,
      message: `${assessment.reason} Please select Essential, Professional, or Enterprise in Manager -> Subscription & Billing.`,
      notifyPlatformAdmins: true,
      adminTitle: `Duplicate Trial Blocked Pending Review: ${businessName}`,
      adminMessage: `${businessName} exceeded automatic free-trial matches (${assessment.priorClaimsCount} prior claim(s) via ${assessment.matchedBy.join(', ')}). Moved to pending_payment.`,
      deferExternalDispatch: params.deferExternalDispatch,
    });

    return {
      activated: false,
      alreadyConsumed: false,
      blockedForAbuse: true,
      reviewStatus: 'flagged_duplicate',
      subscriptionId: sub ? String(sub.id) : null,
      licenceNumber: null,
      trialStartedAt: null,
      trialEndsAt: null,
      deferredNotice,
    };
  }

  const trialEndsAt = addDays(now, TRIAL_DURATION_DAYS).toISOString();
  const claimReviewStatus = assessment.reviewStatus === 'flagged_duplicate' ? 'flagged_duplicate' : 'clear';
  const bizReviewStatus = assessment.reviewStatus === 'flagged_duplicate' ? 'flagged_duplicate' : 'clear';

  // Atomic lock: only succeeds if trial_consumed_at IS NULL and trial_eligible = 1
  const lockRes = await db
    .prepare(
      `UPDATE businesses
       SET trial_started_at = ?, trial_ends_at = ?, trial_consumed_at = ?,
           trial_review_status = ?, trial_review_reason = ?,
           owner_email_canonical = ?, owner_phone_normalized = ?, updated_at = ?
       WHERE id = ? AND trial_consumed_at IS NULL AND trial_eligible = 1`
    )
    .run(
      nowStr,
      trialEndsAt,
      nowStr,
      bizReviewStatus,
      assessment.reason,
      emailCanon,
      phoneNorm,
      nowStr,
      params.businessId
    );

  if (Number(lockRes.changes || 0) === 0) {
    return {
      activated: false,
      alreadyConsumed: true,
      reviewStatus: String(biz.trial_review_status || 'none'),
      subscriptionId: sub ? String(sub.id) : null,
      licenceNumber: null,
      trialStartedAt: biz.trial_started_at ? String(biz.trial_started_at) : null,
      trialEndsAt: biz.trial_ends_at ? String(biz.trial_ends_at) : null,
      deferredNotice: null,
    };
  }

  try {
    await db
      .prepare(
        `INSERT INTO trial_claims
         (id, business_id, owner_user_id, owner_email_canonical, owner_phone_normalized, business_fingerprint, review_status, review_notes, claimed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('trc'),
        params.businessId,
        params.ownerUserId ?? null,
        emailCanon,
        phoneNorm,
        fp,
        claimReviewStatus,
        assessment.reason,
        nowStr
      );
  } catch {
    return {
      activated: false,
      alreadyConsumed: true,
      reviewStatus: bizReviewStatus,
      subscriptionId: sub ? String(sub.id) : null,
      licenceNumber: null,
      trialStartedAt: nowStr,
      trialEndsAt,
      deferredNotice: null,
    };
  }

  const enterprisePlan = (await getSubscriptionPlanByCodeOrId(db, 'enterprise'))!;
  const trialPlanName = `${enterprisePlan.name} (7-Day Free Trial)`;
  const subId = sub ? String(sub.id) : newId('sub');

  if (sub) {
    await db
      .prepare(
        `UPDATE subscriptions
         SET plan_id = ?, plan_code = ?, plan_name = ?, status = 'active', is_trial = 1,
             trial_duration_days = ?, trial_started_at = ?, trial_ends_at = ?,
             annual_price = ?, currency = ?, max_staff = ?, max_branches = ?, features_json = ?,
             starts_at = ?, expires_at = ?, grace_period_days = 0, grace_ends_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        enterprisePlan.id,
        enterprisePlan.code,
        trialPlanName,
        TRIAL_DURATION_DAYS,
        nowStr,
        trialEndsAt,
        enterprisePlan.effectiveAnnualPrice,
        enterprisePlan.currency,
        enterprisePlan.maxStaff,
        enterprisePlan.maxBranches,
        JSON.stringify(enterprisePlan.features),
        nowStr,
        trialEndsAt,
        trialEndsAt,
        nowStr,
        subId
      );
  } else {
    await db
      .prepare(
        `INSERT INTO subscriptions
         (id, business_id, plan_id, plan_code, plan_name, status, is_trial, trial_duration_days,
          trial_started_at, trial_ends_at, annual_price, currency, max_staff, max_branches, features_json,
          starts_at, expires_at, grace_period_days, grace_ends_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
      )
      .run(
        subId,
        params.businessId,
        enterprisePlan.id,
        enterprisePlan.code,
        trialPlanName,
        TRIAL_DURATION_DAYS,
        nowStr,
        trialEndsAt,
        enterprisePlan.effectiveAnnualPrice,
        enterprisePlan.currency,
        enterprisePlan.maxStaff,
        enterprisePlan.maxBranches,
        JSON.stringify(enterprisePlan.features),
        nowStr,
        trialEndsAt,
        trialEndsAt,
        nowStr,
        nowStr
      );
  }

  const lic = await issueOrUpdateLicenceForSubscription(db, {
    businessId: params.businessId,
    subscriptionId: subId,
    planName: trialPlanName,
    expiresAt: trialEndsAt,
    status: 'active',
    authorizedStaff: enterprisePlan.maxStaff,
    authorizedBranches: enterprisePlan.maxBranches,
    features: enterprisePlan.features,
    issuedByUserId: params.ownerUserId ?? null,
    notes: 'Complimentary 7-day Enterprise free trial licence (activated on email verification)',
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    actorUserId: params.ownerUserId ?? null,
    actorName: params.actorName || businessName || 'System',
    action: 'trial_activated',
    entityType: 'subscription',
    entityId: subId,
    newValue: {
      planCode: enterprisePlan.code,
      trialDurationDays: TRIAL_DURATION_DAYS,
      trialStartedAt: nowStr,
      trialEndsAt,
      reviewStatus: bizReviewStatus,
      licenceNumber: lic.licenceNumber,
    },
  });

  if (assessment.reviewStatus === 'flagged_duplicate') {
    await recordAuditLog(db, {
      businessId: params.businessId,
      actorUserId: params.ownerUserId ?? null,
      actorName: params.actorName || businessName || 'System',
      action: 'trial_duplicate_suspected',
      entityType: 'trial_claim',
      entityId: params.businessId,
      newValue: {
        priorClaimsCount: assessment.priorClaimsCount,
        matchedBy: assessment.matchedBy,
        reason: assessment.reason,
      },
    });
  }

  const adminFlagNote =
    assessment.reviewStatus === 'flagged_duplicate'
      ? ` [FLAGGED MULTI-PROPERTY/DUPLICATE: ${assessment.matchedBy.join(', ')}]`
      : '';

  const deferredNotice = await dispatchSubscriptionNotification(db, {
    businessId: params.businessId,
    subscriptionId: subId,
    milestone: 'trial_activated',
    title: `Your 7-Day Enterprise Free Trial Is Active — ${businessName}`,
    message: `Your 7-day Enterprise trial (${lic.licenceNumber}) is active until ${trialEndsAt.slice(0, 10)} UTC. Enjoy full POS, Inventory, Hotel, Accounting, and QR Ordering access, and upgrade anytime before expiry.`,
    notifyPlatformAdmins: true,
    adminTitle: `7-Day Free Trial Activated: ${businessName}${adminFlagNote}`,
    adminMessage: `${businessName} activated its 7-day Enterprise trial (ends ${trialEndsAt.slice(0, 10)} UTC).${assessment.reason ? ` Review note: ${assessment.reason}` : ''}`,
    deferExternalDispatch: params.deferExternalDispatch,
  });

  return {
    activated: true,
    alreadyConsumed: false,
    reviewStatus: bizReviewStatus,
    subscriptionId: subId,
    licenceNumber: lic.licenceNumber,
    trialStartedAt: nowStr,
    trialEndsAt,
    deferredNotice,
  };
}

/**
 * Creates initial subscription + invoice (for direct annual payment) or 7-day Enterprise trial upon business registration.
 * When email verification is required, trial activation stays pending_payment until OTP verification succeeds.
 */
export async function setupSubscriptionOnBusinessRegistration(
  db: DbClient,
  params: {
    businessId: string;
    businessName: string;
    planCode?: string;
    promoCode?: string;
    activateTrial?: boolean;
    startMode?: 'trial' | 'pay_now';
    deferTrialActivation?: boolean;
    ownerEmail?: string;
    ownerPhone?: string;
    city?: string;
    actorUserId: string;
    actorName?: string;
    deferExternalDispatch?: boolean;
  }
) {
  await ensureDefaultSubscriptionPlans(db);
  await initializeOnboardingChecklist(db, params.businessId);

  const wantsTrial =
    params.startMode === 'trial' ||
    (params.startMode !== 'pay_now' && (params.activateTrial === true || !params.planCode?.trim()));

  const chosenCode = wantsTrial ? 'enterprise' : params.planCode?.trim() || 'essential';
  const plan = await getSubscriptionPlanByCodeOrId(db, chosenCode);
  if (!plan) {
    throw new DomainError(`Subscription plan "${chosenCode}" not found.`, 404);
  }

  const now = new Date();
  const nowStr = now.toISOString();
  const subId = newId('sub');

  if (wantsTrial) {
    const emailCanon = canonicalizeTrialEmail(params.ownerEmail || '');
    const phoneNorm = normalizeTrialPhone(params.ownerPhone || '');
    const assessment = await assessTrialEligibilityForRegistration(db, {
      businessId: params.businessId,
      ownerEmail: params.ownerEmail || '',
      ownerPhone: params.ownerPhone || '',
      businessName: params.businessName,
      city: params.city || '',
    });

    if (!assessment.allowAutoTrial) {
      await db
        .prepare(
          `UPDATE businesses
           SET trial_eligible = 0, trial_review_status = 'flagged_duplicate', trial_review_reason = ?,
               owner_email_canonical = ?, owner_phone_normalized = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(assessment.reason, emailCanon, phoneNorm, nowStr, params.businessId);

      await recordAuditLog(db, {
        businessId: params.businessId,
        actorUserId: params.actorUserId,
        actorName: params.actorName || params.businessName,
        action: 'trial_duplicate_blocked_excessive',
        entityType: 'business',
        entityId: params.businessId,
        newValue: {
          priorClaimsCount: assessment.priorClaimsCount,
          matchedBy: assessment.matchedBy,
          reason: assessment.reason,
        },
      });
    } else {
      await db
        .prepare(
          `UPDATE businesses
           SET trial_eligible = 1, trial_review_status = ?, trial_review_reason = ?,
               owner_email_canonical = ?, owner_phone_normalized = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          assessment.reviewStatus === 'flagged_duplicate' ? 'flagged_duplicate' : 'pending_verification',
          assessment.reason,
          emailCanon,
          phoneNorm,
          nowStr,
          params.businessId
        );

      const trialPlanName = `${plan.name} (7-Day Free Trial)`;
      await db
        .prepare(
          `INSERT INTO subscriptions
           (id, business_id, plan_id, plan_code, plan_name, status, is_trial, trial_duration_days,
            annual_price, currency, max_staff, max_branches, features_json, starts_at, expires_at,
            grace_period_days, grace_ends_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending_payment', 1, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?)`
        )
        .run(
          subId,
          params.businessId,
          plan.id,
          plan.code,
          trialPlanName,
          TRIAL_DURATION_DAYS,
          plan.effectiveAnnualPrice,
          plan.currency,
          plan.maxStaff,
          plan.maxBranches,
          JSON.stringify(plan.features),
          nowStr,
          nowStr
        );

      const pendingLic = await issueOrUpdateLicenceForSubscription(db, {
        businessId: params.businessId,
        subscriptionId: subId,
        planName: trialPlanName,
        expiresAt: null,
        status: 'pending',
        authorizedStaff: plan.maxStaff,
        authorizedBranches: plan.maxBranches,
        features: plan.features,
        issuedByUserId: params.actorUserId,
        notes: '7-day Enterprise free trial awaiting email verification',
      });

      if (params.deferTrialActivation) {
        const deferredNotice: DeferredSubscriptionNotice | null = await dispatchSubscriptionNotification(db, {
          businessId: params.businessId,
          subscriptionId: subId,
          milestone: 'registration',
          title: `Verify Email to Start Your 7-Day Free Trial — ${params.businessName}`,
          message: `Verify your registered email using the 6-digit OTP to activate your 7-day Enterprise free trial (${pendingLic.licenceNumber}).`,
          notifyPlatformAdmins: true,
          adminTitle: `New Business Registered (Trial Pending Email Verification): ${params.businessName}`,
          adminMessage: `${params.businessName} registered for the 7-day Enterprise free trial and awaits email verification.`,
          deferExternalDispatch: params.deferExternalDispatch,
        });

        return {
          subscriptionId: subId,
          status: 'pending_payment' as SubscriptionStatus,
          isTrial: true,
          trialPendingVerification: true,
          licenceNumber: pendingLic.licenceNumber,
          invoice: null,
          requiresPayment: false,
          deferredNotice,
        };
      }

      const activated = await activateEligibleSevenDayTrial(db, {
        businessId: params.businessId,
        ownerUserId: params.actorUserId,
        actorName: params.actorName || params.businessName,
        ownerEmail: params.ownerEmail,
        ownerPhone: params.ownerPhone,
        businessName: params.businessName,
        city: params.city,
        deferExternalDispatch: params.deferExternalDispatch,
      });

      return {
        subscriptionId: activated.subscriptionId || subId,
        status: (activated.activated ? 'active' : 'pending_payment') as SubscriptionStatus,
        isTrial: true,
        trialPendingVerification: false,
        licenceNumber: activated.licenceNumber || pendingLic.licenceNumber,
        invoice: null,
        requiresPayment: Boolean(activated.blockedForAbuse),
        deferredNotice: activated.deferredNotice,
      };
    }
  }

  // Standard paid plan registration -> Pending activation + generated annual invoice
  const promo = await evaluatePromoCode(db, {
    promoCode: params.promoCode,
    planCode: plan.code,
    baseAmount: plan.effectiveAnnualPrice,
  });

  await db
    .prepare(
      `INSERT INTO subscriptions
       (id, business_id, plan_id, plan_code, plan_name, status, is_trial, annual_price, currency,
        max_staff, max_branches, features_json, starts_at, expires_at, grace_period_days, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending_payment', 0, ?, ?, ?, ?, ?, NULL, NULL, 7, ?, ?)`
    )
    .run(
      subId,
      params.businessId,
      plan.id,
      plan.code,
      plan.name,
      promo.finalAmount,
      plan.currency,
      plan.maxStaff,
      plan.maxBranches,
      JSON.stringify(plan.features),
      nowStr,
      nowStr
    );

  const lic = await issueOrUpdateLicenceForSubscription(db, {
    businessId: params.businessId,
    subscriptionId: subId,
    planName: plan.name,
    expiresAt: null,
    status: 'pending',
    authorizedStaff: plan.maxStaff,
    authorizedBranches: plan.maxBranches,
    features: plan.features,
    issuedByUserId: params.actorUserId,
    notes: 'Pending initial subscription payment verification',
  });

  const invoiceId = newId('inv');
  const invoiceNumber = generateRef('GNV-INV');
  await db
    .prepare(
      `INSERT INTO subscription_invoices
       (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action,
        subtotal_amount, discount_amount, promo_code, total_amount, currency, status, due_date, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'initial', ?, ?, ?, ?, ?, 'unpaid', ?, ?, ?)`
    )
    .run(
      invoiceId,
      invoiceNumber,
      params.businessId,
      subId,
      plan.id,
      plan.name,
      plan.effectiveAnnualPrice,
      promo.discountAmount,
      promo.promoCode,
      promo.finalAmount,
      plan.currency,
      addDays(now, 7).toISOString(),
      `Annual subscription invoice for ${plan.name} plan`,
      nowStr
    );

  if (promo.offerId) {
    if (db.dialect === 'postgres' && db.rlsContext !== 'platform') {
      await withPlatformAdminTransaction('gnv_promo_redemption', (pTx) =>
        pTx.prepare(`UPDATE promotional_offers SET redemptions_count = redemptions_count + 1 WHERE id = ?`).run(promo.offerId)
      );
    } else {
      await db
        .prepare(`UPDATE promotional_offers SET redemptions_count = redemptions_count + 1 WHERE id = ?`)
        .run(promo.offerId);
    }
  }

  const deferredNotice: DeferredSubscriptionNotice | null = await dispatchSubscriptionNotification(db, {
    businessId: params.businessId,
    subscriptionId: subId,
    milestone: 'registration',
    title: `Complete Your GNV ${plan.name} Subscription`,
    message: `Invoice ${invoiceNumber} (${plan.currency} ${promo.finalAmount.toLocaleString()}) has been generated. Pay via Paystack or Bank Transfer to activate licence ${lic.licenceNumber}.`,
    notifyPlatformAdmins: true,
    adminTitle: `New Business Registered (Awaiting Payment): ${params.businessName}`,
    adminMessage: `${params.businessName} selected ${plan.name}. Invoice ${invoiceNumber} generated.`,
    deferExternalDispatch: params.deferExternalDispatch,
  });

  return {
    subscriptionId: subId,
    status: 'pending_payment' as SubscriptionStatus,
    licenceNumber: lic.licenceNumber,
    invoice: {
      id: invoiceId,
      invoiceNumber,
      planName: plan.name,
      totalAmount: promo.finalAmount,
      currency: plan.currency,
      status: 'unpaid',
    },
    requiresPayment: true,
    deferredNotice,
  };
}

export async function createSubscriptionInvoice(
  db: DbClient,
  params: {
    businessId: string;
    planCodeOrId: string;
    billingAction: 'initial' | 'renewal' | 'upgrade' | 'custom';
    promoCode?: string;
    customPrice?: number;
    actorUserId?: string | null;
    actorName?: string;
  }
) {
  const plan = await getSubscriptionPlanByCodeOrId(db, params.planCodeOrId);
  if (!plan || plan.isArchived) {
    throw new DomainError('Selected subscription plan is unavailable or archived.', 404);
  }

  const sub = (await ensureBusinessSubscriptionInitialized(db, params.businessId)) as Record<string, unknown>;
  const basePrice =
    params.customPrice !== undefined && params.customPrice >= 0
      ? Number(params.customPrice)
      : plan.effectiveAnnualPrice;

  const promo = await evaluatePromoCode(db, {
    promoCode: params.promoCode,
    planCode: plan.code,
    baseAmount: basePrice,
  });

  const nowStr = nowIso();
  const invoiceId = newId('inv');
  const invoiceNumber = generateRef('GNV-INV');

  await db
    .prepare(
      `INSERT INTO subscription_invoices
       (id, invoice_number, business_id, subscription_id, plan_id, plan_name, billing_action,
        subtotal_amount, discount_amount, promo_code, total_amount, currency, status, due_date, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid', ?, ?, ?)`
    )
    .run(
      invoiceId,
      invoiceNumber,
      params.businessId,
      String(sub.id),
      plan.id,
      plan.name,
      params.billingAction,
      basePrice,
      promo.discountAmount,
      promo.promoCode,
      promo.finalAmount,
      plan.currency,
      addDays(nowStr, 7).toISOString(),
      `GNV Annual ${params.billingAction} invoice for ${plan.name}`,
      nowStr
    );

  if (promo.offerId) {
    if (db.dialect === 'postgres' && db.rlsContext !== 'platform') {
      await withPlatformAdminTransaction('gnv_promo_redemption', (pTx) =>
        pTx.prepare(`UPDATE promotional_offers SET redemptions_count = redemptions_count + 1 WHERE id = ?`).run(promo.offerId)
      );
    } else {
      await db
        .prepare(`UPDATE promotional_offers SET redemptions_count = redemptions_count + 1 WHERE id = ?`)
        .run(promo.offerId);
    }
  }

  if (params.actorUserId) {
    await recordAuditLog(db, {
      businessId: params.businessId,
      actorUserId: params.actorUserId,
      actorName: params.actorName || 'Business CEO',
      action: 'subscription_invoice_created',
      entityType: 'subscription_invoice',
      entityId: invoiceId,
      newValue: { invoiceNumber, planCode: plan.code, billingAction: params.billingAction, totalAmount: promo.finalAmount },
    });
  }

  return (await db.prepare(`SELECT * FROM subscription_invoices WHERE id = ?`).get(invoiceId)) as Record<string, unknown>;
}

/**
 * Activates or renews a business subscription inside an atomic transaction after trusted payment verification.
 * Preserves remaining days when renewing an active subscription before expiry!
 */
export async function activateOrRenewSubscriptionFromVerifiedPayment(
  tx: DbClient,
  params: {
    invoiceId: string;
    paymentId: string;
    paymentRef: string;
    provider: 'paystack' | 'flutterwave' | 'bank_transfer' | 'manual_comp';
    providerRef: string;
    paidAmount: number;
    paidCurrency?: string;
    verifiedByUserId?: string | null;
    verifiedByName: string;
    deferExternalDispatch?: boolean;
  }
) {
  const invoice = (await tx
    .prepare(`SELECT * FROM subscription_invoices WHERE id = ?`)
    .get(params.invoiceId)) as Record<string, unknown> | undefined;
  if (!invoice) throw new DomainError('Subscription invoice not found.', 404);

  if (String(invoice.status) === 'paid') {
    return {
      alreadyProcessed: true,
      receiptNumber: String(invoice.receipt_number || ''),
      subscriptionId: String(invoice.subscription_id || ''),
    };
  }

  const payment = (await tx
    .prepare(`SELECT * FROM subscription_payments WHERE id = ?`)
    .get(params.paymentId)) as Record<string, unknown> | undefined;
  if (
    !payment ||
    String(payment.invoice_id) !== String(invoice.id) ||
    String(payment.business_id) !== String(invoice.business_id) ||
    String(payment.payment_ref) !== params.paymentRef ||
    String(payment.provider) !== params.provider
  ) {
    throw new DomainError('Subscription payment ownership or reference mismatch.', 400, 'PAYMENT_OWNERSHIP_MISMATCH');
  }

  const expectedAmount = Number(invoice.total_amount || 0);
  if (
    !Number.isFinite(expectedAmount) ||
    expectedAmount <= 0 ||
    !Number.isFinite(params.paidAmount) ||
    Math.abs(params.paidAmount - expectedAmount) > 0.01 ||
    Math.abs(Number(payment.amount) - expectedAmount) > 0.01
  ) {
    throw new DomainError(
      `Verified amount does not match the subscription invoice total (${expectedAmount}).`,
      400,
      'AMOUNT_MISMATCH'
    );
  }

  const businessId = String(invoice.business_id);
  const plan = await getSubscriptionPlanByCodeOrId(tx, String(invoice.plan_id));
  if (!plan) throw new DomainError('Subscription plan record not found.', 404);
  const invoiceCurrency = String(invoice.currency || '').trim().toUpperCase();
  const paymentCurrency = String(payment.currency || '').trim().toUpperCase();
  const planCurrency = String(plan.currency || '').trim().toUpperCase();
  if (
    !invoiceCurrency ||
    invoiceCurrency !== paymentCurrency ||
    invoiceCurrency !== planCurrency ||
    (params.paidCurrency && invoiceCurrency !== params.paidCurrency.trim().toUpperCase())
  ) {
    throw new DomainError('Subscription payment currency does not match its invoice and plan.', 400, 'CURRENCY_MISMATCH');
  }

  const sub = (await tx
    .prepare(`SELECT * FROM subscriptions WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
    .get(businessId)) as Record<string, unknown> | undefined;

  const platformCfg = await getPlatformBankConfig(tx);
  const graceDays = Number(sub?.grace_period_days ?? platformCfg.defaultGraceDays ?? 7);
  const now = new Date();
  const nowStr = now.toISOString();

  // Critical calendar date rule:
  // If active/expiring_soon and existing expiry is in the future, extend FROM existing expiry_date!
  // Otherwise (pending_payment, expired, grace_period, suspended), start new annual period FROM now!
  const currentStatus = String(sub?.status || 'pending_payment');
  const convertingFromTrial = Boolean(sub && Number(sub.is_trial || 0) === 1);
  const existingExpiry = sub?.expires_at ? new Date(String(sub.expires_at)) : null;
  const isUnexpiredActive =
    sub &&
    ['active', 'expiring_soon'].includes(currentStatus) &&
    Number(sub.is_trial || 0) === 0 &&
    existingExpiry &&
    existingExpiry.getTime() > now.getTime();

  const startsAt = isUnexpiredActive && sub?.starts_at ? String(sub.starts_at) : nowStr;
  const baseDateForAnnual = isUnexpiredActive && existingExpiry ? existingExpiry : now;
  const newExpiresAt =
    plan.durationDays && plan.durationDays !== 365
      ? addDays(baseDateForAnnual, plan.durationDays).toISOString()
      : addCalendarYears(baseDateForAnnual, 1).toISOString();
  const graceEndsAt = addDays(newExpiresAt, graceDays).toISOString();

  const subscriptionId = sub ? String(sub.id) : newId('sub');
  if (sub) {
    await tx
      .prepare(
        `UPDATE subscriptions
         SET plan_id = ?, plan_code = ?, plan_name = ?, status = 'active', is_trial = 0,
             trial_converted_at = CASE WHEN is_trial = 1 THEN COALESCE(trial_converted_at, ?) ELSE trial_converted_at END,
             annual_price = ?, currency = ?, max_staff = ?, max_branches = ?, features_json = ?,
             starts_at = ?, expires_at = ?, grace_period_days = ?, grace_ends_at = ?,
             suspended_at = NULL, suspension_reason = '', cancelled_at = NULL, cancellation_reason = '',
             last_reminder_stage = '', updated_at = ?
         WHERE id = ?`
      )
      .run(
        plan.id,
        plan.code,
        plan.name,
        nowStr,
        expectedAmount,
        plan.currency,
        plan.maxStaff,
        plan.maxBranches,
        JSON.stringify(plan.features),
        startsAt,
        newExpiresAt,
        graceDays,
        graceEndsAt,
        nowStr,
        subscriptionId
      );
  } else {
    await tx
      .prepare(
        `INSERT INTO subscriptions
         (id, business_id, plan_id, plan_code, plan_name, status, is_trial, annual_price, currency,
          max_staff, max_branches, features_json, starts_at, expires_at, grace_period_days, grace_ends_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        subscriptionId,
        businessId,
        plan.id,
        plan.code,
        plan.name,
        expectedAmount,
        plan.currency,
        plan.maxStaff,
        plan.maxBranches,
        JSON.stringify(plan.features),
        startsAt,
        newExpiresAt,
        graceDays,
        graceEndsAt,
        nowStr,
        nowStr
      );
  }

  // Preserve any intentional Root/Admin lock, restriction, suspension, deactivation, or archival — billing payments must never auto-reactivate them
  await tx
    .prepare(
      `UPDATE businesses
       SET status = CASE
             WHEN COALESCE(admin_status_locked, 0) = 0 AND status NOT IN ('restricted', 'suspended', 'deactivated', 'archived') THEN 'active'
             ELSE status
           END,
           suspension_reason = CASE
             WHEN COALESCE(admin_status_locked, 0) = 0 AND status NOT IN ('restricted', 'suspended', 'deactivated', 'archived') THEN ''
             ELSE suspension_reason
           END,
           trial_converted_at = CASE WHEN ? = 1 THEN COALESCE(trial_converted_at, ?) ELSE trial_converted_at END,
           updated_at = ?
       WHERE id = ?`
    )
    .run(convertingFromTrial ? 1 : 0, nowStr, nowStr, businessId);

  const licence = await issueOrUpdateLicenceForSubscription(tx, {
    businessId,
    subscriptionId,
    planName: plan.name,
    expiresAt: newExpiresAt,
    status: 'active',
    authorizedStaff: plan.maxStaff,
    authorizedBranches: plan.maxBranches,
    features: plan.features,
    issuedByUserId: params.verifiedByUserId ?? null,
    notes: `Activated via ${params.provider} (${params.paymentRef})`,
  });

  const receiptNumber = generateRef('GNV-RCP');

  await tx
    .prepare(
      `UPDATE subscription_invoices
       SET status = 'paid', subscription_id = ?, paid_at = ?, receipt_number = ?
       WHERE id = ?`
    )
    .run(subscriptionId, nowStr, receiptNumber, params.invoiceId);

  await tx
    .prepare(
      `UPDATE subscription_payments
       SET status = 'paid', subscription_id = ?, provider_ref = ?, verified_by_user_id = ?,
           verified_by_name = ?, verified_at = ?, receipt_number = ?
       WHERE id = ?`
    )
    .run(
      subscriptionId,
      params.providerRef,
      params.verifiedByUserId ?? null,
      params.verifiedByName,
      nowStr,
      receiptNumber,
      params.paymentId
    );

  // Record in separated GNV platform_subscription_ledger (zero mixing with hotel revenues!)
  await tx
    .prepare(
      `INSERT INTO platform_subscription_ledger
       (id, invoice_ref, business_id, subscription_id, invoice_id, payment_id, plan_name, billing_period, entry_type, amount, currency, status, provider, payment_ref, reconciliation_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'charge', ?, ?, 'paid', ?, ?, ?, ?)`
    )
    .run(
      newId('psl'),
      String(invoice.invoice_number),
      businessId,
      subscriptionId,
      params.invoiceId,
      params.paymentId,
      plan.name,
      String(plan.billingInterval || 'annual'),
      params.paidAmount,
      String(invoice.currency || plan.currency),
      params.provider,
      params.paymentRef,
      params.provider === 'bank_transfer' || params.provider === 'manual_comp' ? 'manual_reconciled' : 'matched',
      nowStr
    );

  await tx
    .prepare(
      `UPDATE business_onboarding_steps SET is_completed = 1, completed_at = ?
       WHERE business_id = ? AND step_key = 'subscription'`
    )
    .run(nowStr, businessId);

  await recordAuditLog(tx, {
    businessId,
    actorUserId: params.verifiedByUserId ?? null,
    actorName: params.verifiedByName,
    action: convertingFromTrial
      ? 'trial_converted_to_paid'
      : isUnexpiredActive
      ? 'subscription_renewed'
      : 'subscription_activated',
    entityType: 'subscription',
    entityId: subscriptionId,
    newValue: {
      planCode: plan.code,
      convertedFromTrial: convertingFromTrial,
      licenceNumber: licence.licenceNumber,
      expiresAt: newExpiresAt,
      invoiceNumber: invoice.invoice_number,
      receiptNumber,
      provider: params.provider,
      amount: params.paidAmount,
    },
  });

  const bizRow = (await tx.prepare(`SELECT name FROM businesses WHERE id = ?`).get(businessId)) as { name: string } | undefined;
  const deferredNotice = await dispatchSubscriptionNotification(tx, {
    businessId,
    subscriptionId,
    milestone: isUnexpiredActive ? 'renewal_success' : 'payment_verified',
    title: isUnexpiredActive
      ? `GNV Subscription Renewed (${plan.name})`
      : `GNV Subscription Activated — Licence ${licence.licenceNumber}`,
    message: `Payment of ${plan.currency} ${params.paidAmount.toLocaleString()} verified cleanly (Receipt ${receiptNumber}). Valid until ${newExpiresAt.slice(0, 10)}.`,
    notifyPlatformAdmins: true,
    adminTitle: `GNV Subscription Payment Verified: ${bizRow?.name || businessId}`,
    adminMessage: `${bizRow?.name || businessId} (${plan.name}) verified via ${params.provider} (${receiptNumber}).`,
    deferExternalDispatch: params.deferExternalDispatch,
  });

  return {
    alreadyProcessed: false,
    receiptNumber,
    subscriptionId,
    licenceNumber: licence.licenceNumber,
    expiresAt: newExpiresAt,
    deferredNotice,
  };
}

export async function initiateGnvSubscriptionGatewayPayment(
  db: DbClient,
  params: {
    businessId: string;
    invoiceId: string;
    provider: GatewayProviderId;
    payerEmail: string;
    callbackUrl?: string;
  }
) {
  await assertGatewayActiveOrThrow(db, params.provider, {
    channel: 'gnv_subscription_init',
    businessId: params.businessId,
  });
  const platCreds = await resolvePlatformGatewayCredentials(db, params.provider);
  if (platCreds.hasModeMismatch) {
    throw new DomainError(
      'GNV Paystack public and secret keys have mismatched test/live modes. Align GNV_PAYSTACK_PUBLIC_KEY and GNV_PAYSTACK_SECRET_KEY before charging.',
      500,
      'GATEWAY_CONFIG_MISMATCH'
    );
  }
  const platformBank = await getPlatformBankConfig(db);
  const { secretKey, publicKey, mode } = platCreds;

  const paymentId = newId('spay');
  const paymentRef = generateRef('GNV-SUB');

  const invoice = await withTenantTransaction(params.businessId, async (tx) => {
    const inv = (await tx
      .prepare(`SELECT * FROM subscription_invoices WHERE id = ? AND business_id = ?`)
      .get(params.invoiceId, params.businessId)) as Record<string, unknown> | undefined;
    if (!inv) throw new DomainError('Subscription invoice not found.', 404);
    if (String(inv.status) === 'paid') throw new DomainError('Invoice is already paid.', 400);

    await tx
      .prepare(
        `INSERT INTO subscription_payments
         (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status, payer_email, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'initiated', ?, ?, ?)`
      )
      .run(
        paymentId,
        paymentRef,
        params.invoiceId,
        params.businessId,
        inv.subscription_id ?? null,
        params.provider,
        Number(inv.total_amount),
        String(inv.currency || 'NGN'),
        params.payerEmail,
        JSON.stringify({
          mode,
          invoiceNumber: inv.invoice_number,
          settlementAccount: {
            bankName: platformBank.bankName,
            accountName: platformBank.accountName,
            accountNumber: platformBank.accountNumber,
            swiftCode: platformBank.swiftCode,
          },
        }),
        nowIso()
      );
    return inv;
  });

  const adapter = getPaymentGatewayAdapter(params.provider);
  const appBase =
    getPublicBrandBaseUrl() ||
    (process.env.NODE_ENV === 'production' ? 'https://hospitalityos.ng' : 'http://localhost:3000');
  const initResult = await adapter.initializeTransaction(
    secretKey
      ? {
          id: `gnv_${params.provider}`,
          business_id: 'gnv_platform',
          provider: params.provider,
          public_key: publicKey,
          secret_key_encrypted: secretKey,
          encryption_key_encrypted: '',
          webhook_secret_encrypted: '',
          is_enabled: 1,
          mode,
          connection_status: 'verified',
          merchant_name: 'GNV Worldwide',
          merchant_email: process.env.EMAIL_ADMIN || 'admin@hospitalityos.ng',
          merchant_id: 'GNV-PLATFORM',
          supports_virtual_accounts: 0,
        }
      : undefined,
    {
      businessId: 'gnv_platform',
      provider: params.provider,
      amount: Number(invoice.total_amount),
      currency: String(invoice.currency || 'NGN'),
      customerEmail: params.payerEmail,
      reference: paymentRef,
      scope: 'gnv_subscription',
      metadata: {
        scope: 'gnv_subscription',
        invoiceId: params.invoiceId,
        targetBusinessId: params.businessId,
        subscriptionPaymentId: paymentId,
      },
      requestedMode: mode,
      callbackUrl: params.callbackUrl || `${appBase}/manager?tab=subscription&paymentRef=${encodeURIComponent(paymentRef)}`,
    }
  );

  return {
    paymentId,
    paymentRef,
    provider: params.provider,
    amount: Number(invoice.total_amount),
    currency: String(invoice.currency || 'NGN'),
    mode: initResult.mode,
    publicKey,
    authorizationUrl: initResult.authorizationUrl,
    requiresExternalRedirect: initResult.requiresExternalRedirect,
    settlementAccount: {
      bankName: platformBank.bankName,
      accountName: platformBank.accountName,
      accountNumber: platformBank.accountNumber,
      swiftCode: platformBank.swiftCode,
    },
    instructions: `${initResult.instructions} Benefiting account: ${platformBank.accountName} (${platformBank.bankName} • ${platformBank.accountNumber} • SWIFT: ${platformBank.swiftCode}).`,
  };
}

export async function verifyGnvSubscriptionGatewayPayment(
  db: DbClient,
  params: {
    businessId: string;
    paymentRef: string;
    confirmSandbox?: boolean;
    simulatedSuccess?: boolean;
    actorUserId?: string | null;
    actorName: string;
  }
) {
  const payment = await withTenantTransaction(params.businessId, async (tx) => {
    const row = (await tx
      .prepare(`SELECT * FROM subscription_payments WHERE payment_ref = ? AND business_id = ?`)
      .get(params.paymentRef, params.businessId)) as Record<string, unknown> | undefined;
    if (!row) throw new DomainError('Subscription payment transaction not found.', 404);
    return row;
  });

  if (['paid', 'refunded'].includes(String(payment.status))) {
    return {
      verified: String(payment.status) === 'paid',
      deduplicated: true,
      status: String(payment.status),
      paymentRef: params.paymentRef,
      receiptNumber: String(payment.receipt_number || ''),
    };
  }

  const provider = String(payment.provider) as GatewayProviderId;
  await assertGatewayActiveOrThrow(db, provider, {
    channel: 'gnv_subscription_verify',
    businessId: params.businessId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
  });

  const { secretKey, mode, hasModeMismatch } = await resolvePlatformGatewayCredentials(db, provider);
  if (hasModeMismatch) {
    throw new DomainError(
      'GNV Paystack public and secret keys have mismatched test/live modes.',
      500,
      'GATEWAY_CONFIG_MISMATCH'
    );
  }

  const adapter = getPaymentGatewayAdapter(provider);
  const result = await adapter.verifyTransaction(
    secretKey
      ? {
          id: `gnv_${provider}`,
          business_id: 'gnv_platform',
          provider,
          public_key: '',
          secret_key_encrypted: secretKey,
          encryption_key_encrypted: '',
          webhook_secret_encrypted: '',
          is_enabled: 1,
          mode,
          connection_status: 'verified',
          merchant_name: 'GNV Worldwide',
          merchant_email: process.env.EMAIL_ADMIN || 'admin@hospitalityos.ng',
          merchant_id: 'GNV-PLATFORM',
          supports_virtual_accounts: 0,
        }
      : undefined,
    {
      reference: params.paymentRef,
      expectedAmount: Number(payment.amount),
      expectedCurrency: String(payment.currency || 'NGN'),
      expectedMetadata: {
        scope: 'gnv_subscription',
        businessId: params.businessId,
      },
      confirmSandbox: params.confirmSandbox,
      simulatedSuccess: params.simulatedSuccess,
    }
  );

  if (!result.verified) {
    if (result.status === 'pending') {
      return {
        verified: false,
        status: result.status,
        message: result.message,
      };
    }

    const mappedStatus = result.status === 'refunded' ? 'refunded' : 'failed';
    const failedNotice = await withTenantTransaction(params.businessId, async (tx) => {
      await tx
        .prepare(
          `UPDATE subscription_payments
           SET status = ?, rejection_reason = ?
           WHERE id = ? AND status IN ('initiated', 'pending_verification')`
        )
        .run(mappedStatus, `${result.status.toUpperCase()}: ${result.message}`, String(payment.id));
      await tx
        .prepare(`UPDATE subscription_invoices SET status = 'failed' WHERE id = ? AND status = 'unpaid'`)
        .run(String(payment.invoice_id));

      return dispatchSubscriptionNotification(tx, {
        businessId: params.businessId,
        subscriptionId: payment.subscription_id ? String(payment.subscription_id) : null,
        milestone: 'payment_failed',
        title: `GNV Subscription Payment ${result.status === 'abandoned' ? 'Abandoned' : 'Failed'}`,
        message: `${result.message} (Ref: ${params.paymentRef}). Please retry or pay via Bank Transfer.`,
        notifyPlatformAdmins: true,
        deferExternalDispatch: true,
      });
    });

    if (failedNotice) {
      await deliverDeferredSubscriptionNotice(db, failedNotice);
    }

    return { verified: false, status: result.status, message: result.message };
  }

  const eventKey = `platform_subscription:${provider}:${params.paymentRef}`;
  const activated = await withTenantTransaction(params.businessId, async (tx) => {
    const existingEvent = await tx
      .prepare(`SELECT id FROM payment_webhook_events WHERE event_key = ?`)
      .get(eventKey);
    if (existingEvent) {
      return { alreadyProcessed: true, receiptNumber: String(payment.receipt_number || '') };
    }

    await tx
      .prepare(
        `INSERT INTO payment_webhook_events (id, scope, provider, event_key, business_id, status, payload_json, processed_at)
         VALUES (?, 'platform_subscription', ?, ?, ?, 'processed', ?, ?)`
      )
      .run(newId('whe'), provider, eventKey, params.businessId, JSON.stringify(result), nowIso());

    return activateOrRenewSubscriptionFromVerifiedPayment(tx, {
      invoiceId: String(payment.invoice_id),
      paymentId: String(payment.id),
      paymentRef: params.paymentRef,
      provider,
      providerRef: result.providerRef,
      paidAmount: result.amount,
      verifiedByUserId: params.actorUserId ?? null,
      verifiedByName: `${provider.toUpperCase()} Server Verification (${params.actorName})`,
      deferExternalDispatch: true,
    });
  });

  const { deferredNotice, ...publicResult } = activated as typeof activated & {
    deferredNotice?: DeferredSubscriptionNotice | null;
  };
  if (deferredNotice) {
    await deliverDeferredSubscriptionNotice(db, deferredNotice);
  }

  return { verified: true, status: 'successful', ...publicResult };
}

export async function submitGnvBankTransfer(
  db: DbClient,
  params: {
    businessId: string;
    invoiceId: string;
    senderName: string;
    senderBank: string;
    transferProofUrl?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const paymentId = newId('spay');
  const paymentRef = generateRef('GNV-TRF');
  const nowStr = nowIso();

  const deferredNotice = await withTenantTransaction(params.businessId, async (tx) => {
    const invoice = (await tx
      .prepare(`SELECT * FROM subscription_invoices WHERE id = ? AND business_id = ?`)
      .get(params.invoiceId, params.businessId)) as Record<string, unknown> | undefined;
    if (!invoice) throw new DomainError('Subscription invoice not found.', 404);
    if (String(invoice.status) === 'paid') throw new DomainError('This invoice has already been paid.', 400);

    await tx
      .prepare(
        `INSERT INTO subscription_payments
         (id, payment_ref, invoice_id, business_id, subscription_id, provider, amount, currency, status,
          transfer_sender_name, transfer_bank_name, transfer_proof_url, created_at)
         VALUES (?, ?, ?, ?, ?, 'bank_transfer', ?, ?, 'pending_verification', ?, ?, ?, ?)`
      )
      .run(
        paymentId,
        paymentRef,
        params.invoiceId,
        params.businessId,
        invoice.subscription_id ?? null,
        Number(invoice.total_amount),
        String(invoice.currency || 'NGN'),
        params.senderName.trim(),
        params.senderBank.trim(),
        params.transferProofUrl || '',
        nowStr
      );

    await tx
      .prepare(`UPDATE subscription_invoices SET status = 'pending_verification' WHERE id = ?`)
      .run(params.invoiceId);

    const biz = (await tx.prepare(`SELECT name FROM businesses WHERE id = ?`).get(params.businessId)) as { name: string } | undefined;

    await recordAuditLog(tx, {
      businessId: params.businessId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'subscription_bank_transfer_submitted',
      entityType: 'subscription_payment',
      entityId: paymentId,
      newValue: {
        paymentRef,
        invoiceNumber: invoice.invoice_number,
        amount: invoice.total_amount,
        senderName: params.senderName,
        senderBank: params.senderBank,
      },
    });

    return dispatchSubscriptionNotification(tx, {
      businessId: params.businessId,
      subscriptionId: invoice.subscription_id ? String(invoice.subscription_id) : null,
      milestone: 'payment_pending',
      title: `Bank Transfer Submitted — Pending GNV Verification (${paymentRef})`,
      message: `Your bank transfer claim of ${invoice.currency} ${Number(invoice.total_amount).toLocaleString()} is queued for GNV Super Admin verification. Access unlocks once cleared.`,
      notifyPlatformAdmins: true,
      adminTitle: `Subscription Bank Transfer Awaiting Verification: ${biz?.name || params.businessId}`,
      adminMessage: `${biz?.name || params.businessId} submitted transfer ${paymentRef} (${invoice.currency} ${Number(invoice.total_amount).toLocaleString()}) from ${params.senderName} (${params.senderBank}).`,
      deferExternalDispatch: true,
    });
  });

  if (deferredNotice) {
    await deliverDeferredSubscriptionNotice(db, deferredNotice);
  }

  return { paymentId, paymentRef, status: 'pending_verification' };
}

export async function getBusinessSubscriptionSummary(client: DbClient, businessId: string) {
  const run = async (db: DbClient) => {
    let sub = await ensureBusinessSubscriptionInitialized(db, businessId);
  const nowMs = Date.now();
  const isTrialSub = Number(sub.is_trial || 0) === 1;
  if (isTrialSub && ['active', 'expiring_soon', 'grace_period'].includes(String(sub.status)) && sub.expires_at) {
    if (nowMs >= new Date(String(sub.expires_at)).getTime()) {
      const nowStr = nowIso();
      await db
        .prepare(`UPDATE subscriptions SET status = 'expired', grace_period_days = 0, grace_ends_at = expires_at, updated_at = ? WHERE id = ?`)
        .run(nowStr, String(sub.id));
      await db
        .prepare(`UPDATE licences SET status = 'expired', updated_at = ? WHERE subscription_id = ?`)
        .run(nowStr, String(sub.id));
      sub = { ...sub, status: 'expired', grace_period_days: 0 };
    }
  }

  const [bizRow, licence, activeStaffCount, occupiedBranchRow, liveBranchRow, closedBranchRow, archivedBranchRow, invoices, payments, onboarding, notifications, platformBank] =
    await Promise.all([
      db
        .prepare(
          `SELECT timezone, trial_eligible, trial_started_at, trial_ends_at, trial_consumed_at,
                  trial_converted_at, trial_review_status, trial_review_reason
           FROM businesses WHERE id = ?`
        )
        .get(businessId) as Promise<Record<string, unknown> | undefined>,
      db.prepare(`SELECT * FROM licences WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`).get(businessId) as Promise<Record<string, unknown> | undefined>,
      countBillableActiveStaff(db, businessId),
      db.prepare(`SELECT COUNT(*) AS cnt FROM branches WHERE business_id = ? AND status IN ('active', 'temporarily_closed')`).get(businessId) as Promise<{ cnt: number }>,
      db.prepare(`SELECT COUNT(*) AS cnt FROM branches WHERE business_id = ? AND status = 'active'`).get(businessId) as Promise<{ cnt: number }>,
      db.prepare(`SELECT COUNT(*) AS cnt FROM branches WHERE business_id = ? AND status = 'temporarily_closed'`).get(businessId) as Promise<{ cnt: number }>,
      db.prepare(`SELECT COUNT(*) AS cnt FROM branches WHERE business_id = ? AND status = 'archived'`).get(businessId) as Promise<{ cnt: number }>,
      db.prepare(`SELECT * FROM subscription_invoices WHERE business_id = ? ORDER BY created_at DESC LIMIT 30`).all(businessId),
      db.prepare(`SELECT * FROM subscription_payments WHERE business_id = ? ORDER BY created_at DESC LIMIT 30`).all(businessId),
      computeOnboardingProgress(db, businessId),
      db.prepare(`SELECT * FROM subscription_notifications WHERE business_id = ? ORDER BY created_at DESC LIMIT 20`).all(businessId),
      getPlatformBankConfig(db),
    ]);

  const expiresAt = sub.expires_at ? String(sub.expires_at) : null;
  const trialStartedAt = sub.trial_started_at
    ? String(sub.trial_started_at)
    : isTrialSub && sub.starts_at
    ? String(sub.starts_at)
    : bizRow?.trial_started_at
    ? String(bizRow.trial_started_at)
    : null;
  const trialEndsAt = sub.trial_ends_at
    ? String(sub.trial_ends_at)
    : isTrialSub && expiresAt
    ? expiresAt
    : bizRow?.trial_ends_at
    ? String(bizRow.trial_ends_at)
    : null;
  const timing = formatRemainingTrialTime(expiresAt);
  const pendingInvRow = (await db
    .prepare(`SELECT COUNT(*) AS cnt FROM employee_invitations WHERE business_id = ? AND status = 'pending'`)
    .get(businessId)) as { cnt: number } | undefined;
  const maxStaffLimit = Number(sub.max_staff || 3);

  return {
    subscription: {
      id: String(sub.id),
      businessId: String(sub.business_id),
      planId: String(sub.plan_id),
      planCode: String(sub.plan_code),
      planName: String(sub.plan_name),
      status: String(sub.status) as SubscriptionStatus,
      isTrial: isTrialSub,
      trialDurationDays: Number(sub.trial_duration_days || TRIAL_DURATION_DAYS),
      trialStartedAt,
      trialEndsAt,
      trialConvertedAt: sub.trial_converted_at
        ? String(sub.trial_converted_at)
        : bizRow?.trial_converted_at
        ? String(bizRow.trial_converted_at)
        : null,
      trialEligible: Number(bizRow?.trial_eligible ?? 1) === 1,
      trialReviewStatus: String(bizRow?.trial_review_status || 'none'),
      trialReviewReason: String(bizRow?.trial_review_reason || ''),
      businessTimezone: String(bizRow?.timezone || 'Africa/Lagos'),
      annualPrice: Number(sub.annual_price || 0),
      currency: String(sub.currency || 'NGN'),
      maxStaff: Number(sub.max_staff || 3),
      maxBranches: Number(sub.max_branches || 1),
      features: safeJsonParse<SaasFeatureKey[]>(sub.features_json, []),
      startsAt: sub.starts_at ? String(sub.starts_at) : null,
      expiresAt,
      remainingDays: timing.remainingDays,
      remainingHours: timing.remainingHours,
      remainingMinutes: timing.remainingMinutes,
      remainingMs: timing.remainingMs,
      remainingLabel: timing.remainingLabel,
      gracePeriodDays: isTrialSub ? 0 : Number(sub.grace_period_days ?? 7),
      graceEndsAt: sub.grace_ends_at ? String(sub.grace_ends_at) : null,
      suspensionReason: String(sub.suspension_reason || ''),
      autoRenewConsent: Number(sub.auto_renew_consent || 0) === 1,
    },
    usage: {
      activeStaff: activeStaffCount,
      maxStaff: maxStaffLimit,
      availableStaff: Math.max(0, maxStaffLimit - activeStaffCount),
      overStaffLimit: activeStaffCount > maxStaffLimit,
      pendingInvitations: Number(pendingInvRow?.cnt || 0),
      activeBranches: Number(occupiedBranchRow.cnt),
      occupiedBranches: Number(occupiedBranchRow.cnt),
      liveActiveBranches: Number(liveBranchRow.cnt),
      temporarilyClosedBranches: Number(closedBranchRow.cnt),
      archivedBranches: Number(archivedBranchRow.cnt),
      maxBranches: Number(sub.max_branches || 1),
    },
    licence: licence
      ? {
          id: String(licence.id),
          licenceNumber: String(licence.licence_number),
          status: String(licence.status) as LicenceStatus,
          issuedAt: String(licence.issued_at),
          expiresAt: licence.expires_at ? String(licence.expires_at) : null,
          planName: String(licence.plan_name),
          authorizedStaff: Number(licence.authorized_staff),
          authorizedBranches: Number(licence.authorized_branches),
        }
      : null,
    invoices,
    payments,
    onboarding,
    notifications,
    platformBank,
    platformGateways: await getPlatformGatewayPublicStatus(db),
  };
  };
  if (client.dialect === 'postgres' && !client.rlsContext) {
    return withTenantTransaction(businessId, run);
  }
  return run(client);
}

/**
 * Canonical paid-seat counter: counts all active employees except the verified business owner
 * (businesses.owner_user_id = employees.user_id AND employees.role = 'ceo' AND users.portal_type = 'ceo'),
 * plus any active business_owned riders lacking an employee row without double counting.
 */
export async function countBillableActiveStaff(db: DbClient, businessId: string): Promise<number> {
  const empRow = (await db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM employees e
       JOIN businesses b ON b.id = e.business_id
       LEFT JOIN users u ON u.id = e.user_id
       WHERE e.business_id = ?
         AND e.status = 'active'
         AND NOT (
           b.owner_user_id IS NOT NULL
           AND e.user_id = b.owner_user_id
           AND e.role = 'ceo'
           AND COALESCE(u.portal_type, '') = 'ceo'
         )`
    )
    .get(businessId)) as { cnt: number } | undefined;

  const unlinkedRiderRow = (await db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM riders r
       WHERE r.business_id = ?
         AND r.rider_type = 'business_owned'
         AND r.account_status = 'active'
         AND (
           r.user_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM employees e
             WHERE e.business_id = r.business_id AND e.user_id = r.user_id
           )
         )`
    )
    .get(businessId)) as { cnt: number } | undefined;

  return Number(empRow?.cnt || 0) + Number(unlinkedRiderRow?.cnt || 0);
}

export interface BusinessWorkforceSummary {
  totalEmployees: number;
  activeEmployees: number;
  suspendedEmployees: number;
  terminatedEmployees: number;
  archivedEmployees: number;
  managersCount: number;
  accountantsCount: number;
  operationalStaffCount: number;
  usedStaffSeats: number;
  maxStaffSeats: number;
  availableStaffSeats: number;
  pendingInvitations: number;
  overStaffLimit: boolean;
  planCode: string;
  planName: string;
  seatLimitMessage: string | null;
  branchAllocation: Array<{
    branchId: string;
    branchName: string;
    branchCode: string;
    branchStatus: string;
    activeCount: number;
    totalCount: number;
  }>;
  departmentAllocation: Array<{
    departmentId: string;
    departmentName: string;
    departmentType: string;
    branchId: string;
    branchName: string;
    activeCount: number;
  }>;
}

/**
 * Returns authoritative workforce headcounts, role breakdowns, branch/department
 * allocations, and subscription seat usage (with verified business owner excluded).
 */
export async function getBusinessWorkforceSummary(
  db: DbClient,
  businessId: string
): Promise<BusinessWorkforceSummary> {
  if (db.dialect === 'postgres' && !db.rlsContext) {
    return withTenantTransaction(businessId, (tx) => getBusinessWorkforceSummary(tx, businessId));
  }
  const counts = (await db
    .prepare(
      `SELECT
         COUNT(*) AS total_count,
         SUM(CASE WHEN e.status = 'active' THEN 1 ELSE 0 END) AS active_count,
         SUM(CASE WHEN e.status = 'suspended' THEN 1 ELSE 0 END) AS suspended_count,
         SUM(CASE WHEN e.status = 'terminated' THEN 1 ELSE 0 END) AS terminated_count,
         SUM(CASE WHEN e.status = 'archived' THEN 1 ELSE 0 END) AS archived_count,
         SUM(CASE WHEN e.status = 'active' AND e.role IN ('manager', 'branch_manager', 'delivery_manager') THEN 1 ELSE 0 END) AS managers_count,
         SUM(CASE WHEN e.status = 'active' AND e.role = 'accountant' THEN 1 ELSE 0 END) AS accountants_count
       FROM employees e
       JOIN businesses b ON b.id = e.business_id
       LEFT JOIN users u ON u.id = e.user_id
       WHERE e.business_id = ?
         AND NOT (
           b.owner_user_id IS NOT NULL
           AND e.user_id = b.owner_user_id
           AND e.role = 'ceo'
           AND COALESCE(u.portal_type, '') = 'ceo'
         )`
    )
    .get(businessId)) as Record<string, unknown> | undefined;

  const usedStaffSeats = await countBillableActiveStaff(db, businessId);
  const sub = (await db
    .prepare(
      `SELECT s.max_staff, s.plan_code, p.name AS plan_name
       FROM subscriptions s
       LEFT JOIN subscription_plans p ON p.code = s.plan_code
       WHERE s.business_id = ?
       ORDER BY s.created_at DESC LIMIT 1`
    )
    .get(businessId)) as { max_staff?: number; plan_code?: string; plan_name?: string } | undefined;

  const pendingRow = (await db
    .prepare(`SELECT COUNT(*) AS cnt FROM employee_invitations WHERE business_id = ? AND status = 'pending'`)
    .get(businessId)) as { cnt: number } | undefined;

  const branchRows = (await db
    .prepare(
      `SELECT b.id AS branch_id, b.name AS branch_name, b.code AS branch_code, b.status AS branch_status,
              SUM(CASE WHEN e.id IS NOT NULL AND e.status = 'active'
                AND NOT (biz.owner_user_id IS NOT NULL AND e.user_id = biz.owner_user_id AND e.role = 'ceo' AND COALESCE(u.portal_type, '') = 'ceo')
                THEN 1 ELSE 0 END) AS active_count,
              SUM(CASE WHEN e.id IS NOT NULL
                AND NOT (biz.owner_user_id IS NOT NULL AND e.user_id = biz.owner_user_id AND e.role = 'ceo' AND COALESCE(u.portal_type, '') = 'ceo')
                THEN 1 ELSE 0 END) AS total_count
       FROM branches b
       JOIN businesses biz ON biz.id = b.business_id
       LEFT JOIN employees e ON e.branch_id = b.id AND e.business_id = b.business_id
       LEFT JOIN users u ON u.id = e.user_id
       WHERE b.business_id = ?
       GROUP BY b.id, b.name, b.code, b.status
       ORDER BY b.is_primary DESC, b.name ASC`
    )
    .all(businessId)) as Array<Record<string, unknown>>;

  const deptRows = (await db
    .prepare(
      `SELECT d.id AS department_id, d.name AS department_name, d.type AS department_type,
              d.branch_id, b.name AS branch_name,
              SUM(CASE WHEN e.id IS NOT NULL AND e.status = 'active'
                AND NOT (biz.owner_user_id IS NOT NULL AND e.user_id = biz.owner_user_id AND e.role = 'ceo' AND COALESCE(u.portal_type, '') = 'ceo')
                THEN 1 ELSE 0 END) AS active_count
       FROM departments d
       JOIN branches b ON b.id = d.branch_id
       JOIN businesses biz ON biz.id = d.business_id
       LEFT JOIN employees e ON e.department_id = d.id AND e.business_id = d.business_id
       LEFT JOIN users u ON u.id = e.user_id
       WHERE d.business_id = ?
       GROUP BY d.id, d.name, d.type, d.branch_id, b.name
       ORDER BY b.name ASC, d.name ASC`
    )
    .all(businessId)) as Array<Record<string, unknown>>;

  const activeEmployees = Number(counts?.active_count || 0);
  const managersCount = Number(counts?.managers_count || 0);
  const accountantsCount = Number(counts?.accountants_count || 0);
  const maxStaffSeats = Number(sub?.max_staff || 3);
  const availableStaffSeats = Math.max(0, maxStaffSeats - usedStaffSeats);
  const overStaffLimit = usedStaffSeats > maxStaffSeats;
  const seatLimitMessage = overStaffLimit
    ? `Active staff seats (${usedStaffSeats}/${maxStaffSeats}) exceed your ${sub?.plan_name || 'current'} plan limit after downgrade. Existing staff remain active; upgrade your plan or suspend/archive unused accounts before adding new staff.`
    : usedStaffSeats >= maxStaffSeats
      ? `All ${maxStaffSeats} staff seats on your ${sub?.plan_name || 'current'} plan are in use. Upgrade your plan or suspend/archive an existing employee to free a seat.`
      : null;

  return {
    totalEmployees: Number(counts?.total_count || 0),
    activeEmployees,
    suspendedEmployees: Number(counts?.suspended_count || 0),
    terminatedEmployees: Number(counts?.terminated_count || 0),
    archivedEmployees: Number(counts?.archived_count || 0),
    managersCount,
    accountantsCount,
    operationalStaffCount: Math.max(0, activeEmployees - managersCount - accountantsCount),
    usedStaffSeats,
    maxStaffSeats,
    availableStaffSeats,
    pendingInvitations: Number(pendingRow?.cnt || 0),
    overStaffLimit,
    planCode: String(sub?.plan_code || 'essential'),
    planName: String(sub?.plan_name || 'Essential'),
    seatLimitMessage,
    branchAllocation: branchRows.map((r) => ({
      branchId: String(r.branch_id),
      branchName: String(r.branch_name),
      branchCode: String(r.branch_code),
      branchStatus: String(r.branch_status || 'active'),
      activeCount: Number(r.active_count || 0),
      totalCount: Number(r.total_count || 0),
    })),
    departmentAllocation: deptRows.map((r) => ({
      departmentId: String(r.department_id),
      departmentName: String(r.department_name),
      departmentType: String(r.department_type),
      branchId: String(r.branch_id),
      branchName: String(r.branch_name),
      activeCount: Number(r.active_count || 0),
    })),
  };
}

export async function countOccupiedBranches(db: DbClient, businessId: string): Promise<number> {
  const row = (await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM branches
       WHERE business_id = ? AND status IN ('active', 'temporarily_closed')`
    )
    .get(businessId)) as { cnt: number } | undefined;
  return Number(row?.cnt || 0);
}

export async function countActiveBranches(db: DbClient, businessId: string): Promise<number> {
  const row = (await db
    .prepare(`SELECT COUNT(*) AS cnt FROM branches WHERE business_id = ? AND status = 'active'`)
    .get(businessId)) as { cnt: number } | undefined;
  return Number(row?.cnt || 0);
}

/**
 * Serializes concurrent staff/rider/branch quota checks inside a transaction by locking the business row on Postgres.
 */
export async function assertTransactionalQuota(
  tx: DbClient,
  businessId: string,
  options?: {
    feature?: SaasFeatureKey;
    checkStaffLimit?: boolean;
    checkBranchLimit?: boolean;
    checkBranchReopenLimit?: boolean;
    allowDuringRestricted?: boolean;
  }
) {
  if (tx.dialect === 'postgres') {
    await tx.prepare(`SELECT id FROM businesses WHERE id = ? FOR UPDATE`).get(businessId);
  }
  return assertSubscriptionAccess(tx, businessId, options);
}

/**
 * Backend access-control enforcement for subscription status, staff/branch limits, and feature entitlements.
 */
export async function assertSubscriptionAccess(
  client: DbClient,
  businessId: string,
  options?: {
    feature?: SaasFeatureKey;
    checkStaffLimit?: boolean;
    checkBranchLimit?: boolean;
    checkBranchReopenLimit?: boolean;
    allowDuringRestricted?: boolean;
  }
) {
  const run = async (db: DbClient) => {
    const bizRow = (await db
    .prepare(`SELECT status, admin_status_locked, admin_status_reason, suspension_reason FROM businesses WHERE id = ?`)
    .get(businessId)) as
    | { status?: string; admin_status_locked?: number; admin_status_reason?: string; suspension_reason?: string }
    | undefined;
  if (!bizRow) {
    throw new AuthError('Business not found', 404, 'BUSINESS_NOT_FOUND');
  }
  const bizStatus = String(bizRow.status || 'active');
  if (['suspended', 'deactivated', 'archived'].includes(bizStatus) && !options?.allowDuringRestricted) {
    const why = String(bizRow.admin_status_reason || bizRow.suspension_reason || '').trim();
    throw new AuthError(
      `Business account is currently ${bizStatus}${why ? `: ${why}` : ''}. Contact GNV Support.`,
      403,
      'BUSINESS_ACCOUNT_RESTRICTED'
    );
  }

  const sub = await ensureBusinessSubscriptionInitialized(db, businessId);
  let status = String(sub.status) as SubscriptionStatus;
  const isTrialSub = Number(sub.is_trial || 0) === 1;
  const nowMs = Date.now();

  // Real-time expiry & grace guard even between cron sweeps (trials have strict 0-day unpaid grace)
  if (['active', 'expiring_soon'].includes(status) && sub.expires_at) {
    const expMs = new Date(String(sub.expires_at)).getTime();
    if (nowMs >= expMs) {
      const graceMs = isTrialSub
        ? expMs
        : sub.grace_ends_at
        ? new Date(String(sub.grace_ends_at)).getTime()
        : expMs + Number(sub.grace_period_days || 7) * 86_400_000;
      status = !isTrialSub && nowMs < graceMs ? 'grace_period' : 'expired';
      await db
        .prepare(`UPDATE subscriptions SET status = ?, updated_at = ? WHERE id = ?`)
        .run(status, nowIso(), String(sub.id));
      await db
        .prepare(`UPDATE licences SET status = ?, updated_at = ? WHERE subscription_id = ?`)
        .run(status, nowIso(), String(sub.id));
    }
  } else if (
    status === 'grace_period' &&
    (isTrialSub || (sub.grace_ends_at && nowMs >= new Date(String(sub.grace_ends_at)).getTime()))
  ) {
    status = 'expired';
    await db
      .prepare(`UPDATE subscriptions SET status = 'expired', grace_period_days = CASE WHEN is_trial = 1 THEN 0 ELSE grace_period_days END, updated_at = ? WHERE id = ?`)
      .run(nowIso(), String(sub.id));
    await db
      .prepare(`UPDATE licences SET status = 'expired', updated_at = ? WHERE subscription_id = ?`)
      .run(nowIso(), String(sub.id));
  }

  const restrictedStatuses = new Set(['pending_payment', 'expired', 'suspended', 'cancelled']);
  if (restrictedStatuses.has(status) && !options?.allowDuringRestricted) {
    const reasonText =
      status === 'suspended'
        ? `Business account suspended${sub.suspension_reason ? `: ${sub.suspension_reason}` : ''}. Contact GNV Support or settle billing.`
        : isTrialSub && status === 'pending_payment'
        ? 'Verify your registered email address to activate your 7-day free trial, or select an annual plan in Manager -> Subscription & Billing.'
        : isTrialSub && status === 'expired'
        ? 'Your 7-day free trial has expired. Your business data is safely preserved—upgrade to Essential, Professional, or Enterprise in Manager -> Subscription & Billing.'
        : status === 'pending_payment'
        ? 'Your GNV subscription payment is pending verification. Complete payment in Manager -> Subscription & Billing to unlock operations.'
        : `Your GNV annual subscription has ${status}. Renew in Manager -> Subscription & Billing to restore operations.`;
    throw new AuthError(reasonText, 402, 'SUBSCRIPTION_RESTRICTED');
  }

  const features = safeJsonParse<string[]>(sub.features_json, []);
  if (options?.feature && !features.includes(options.feature)) {
    throw new AuthError(
      `Your current plan (${sub.plan_name}) does not include "${options.feature}". Upgrade your GNV subscription to unlock this module.`,
      403,
      'PLAN_FEATURE_RESTRICTED'
    );
  }

  if (options?.checkStaffLimit) {
    const staffCount = await countBillableActiveStaff(db, businessId);
    const maxStaff = Number(sub.max_staff || 3);
    if (staffCount >= maxStaff) {
      throw new AuthError(
        `Staff limit reached (${staffCount}/${maxStaff} active staff on ${sub.plan_name} plan). Upgrade your GNV subscription to add more staff.`,
        403,
        'STAFF_LIMIT_REACHED'
      );
    }
  }

  if (options?.checkBranchLimit) {
    const occupiedCount = await countOccupiedBranches(db, businessId);
    const maxBranches = Number(sub.max_branches || 1);
    if (occupiedCount >= maxBranches) {
      throw new AuthError(
        `Branch limit reached (${occupiedCount}/${maxBranches} occupied branch slots on ${sub.plan_name} plan — active and temporarily closed branches both count toward slots). Archive an unused branch or upgrade your GNV subscription.`,
        403,
        'BRANCH_LIMIT_REACHED'
      );
    }
  }

  if (options?.checkBranchReopenLimit) {
    const occupiedCount = await countOccupiedBranches(db, businessId);
    const activeCount = await countActiveBranches(db, businessId);
    const maxBranches = Number(sub.max_branches || 1);
    if (occupiedCount > maxBranches || activeCount >= maxBranches) {
      const detail =
        occupiedCount > maxBranches
          ? `${occupiedCount}/${maxBranches} branch slots are currently occupied (active + temporarily closed) on ${sub.plan_name} plan. Archive unused branches or upgrade your GNV subscription before reopening.`
          : `${activeCount}/${maxBranches} active branch(es) already running on ${sub.plan_name} plan. Upgrade your GNV subscription or close/archive another branch first.`;
      throw new AuthError(`Cannot reopen branch: ${detail}`, 403, 'BRANCH_LIMIT_REACHED');
    }
  }

  return {
    subscriptionId: String(sub.id),
    planCode: String(sub.plan_code),
    planName: String(sub.plan_name),
    status,
    features,
    maxStaff: Number(sub.max_staff || 3),
    maxBranches: Number(sub.max_branches || 1),
  };
  };
  if (client.dialect === 'postgres' && !client.rlsContext) {
    return withTenantTransaction(businessId, run);
  }
  return run(client);
}

export function hashSubscriptionVerifyDigest(ref: string): string {
  return crypto.createHash('sha256').update(ref).digest('hex').slice(0, 12).toUpperCase();
}
