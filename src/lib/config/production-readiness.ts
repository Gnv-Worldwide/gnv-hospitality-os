import fs from 'node:fs';
import path from 'node:path';

export interface ProductionReadinessReport {
  checkedAt: string;
  environment: string;
  readyForProductionLaunch: boolean;
  readyForRealCustomerPayments: boolean;
  verdict: 'GO' | 'NO_GO';
  missingRequired: string[];
  warnings: string[];
  checks: {
    securitySecretsConfigured: boolean;
    cronSecretConfigured: boolean;
    persistentStorageConfigured: boolean;
    databaseConfigured: boolean;
    databaseRlsRoleEnforced: boolean;
    publicAppUrlHttps: boolean;
    emailDeliveryConfigured: boolean;
    emailWebhookSecretConfigured: boolean;
    gnvSubscriptionGatewayConfigured: boolean;
    schedulerConfigPresent: boolean;
    paymentOwnershipSeparationEnforced: boolean;
    governmentIdentityApiConnected: boolean;
  };
}

const DEV_DEFAULT_AUTH = 'hospitality-os-dev-secret-change-in-production';
const PLACEHOLDER_PREFIXES = ['replace-with-', 'paste-your-', 'changeme', 'example-'];

function isRealSecret(val: string | undefined, minLen = 16): boolean {
  if (!val) return false;
  const trimmed = val.trim();
  if (trimmed.length < minLen) return false;
  if (trimmed === DEV_DEFAULT_AUTH) return false;
  const low = trimmed.toLowerCase();
  if (PLACEHOLDER_PREFIXES.some((p) => low.startsWith(p))) return false;
  if (low.includes('[your-')) return false;
  return true;
}

/**
 * Evaluates platform-wide production readiness without ever returning raw secret values.
 * Used by `/api/health` (minimal summary) and Super Admin readiness diagnostics.
 */
export function evaluateProductionReadiness(): ProductionReadinessReport {
  const missingRequired: string[] = [];
  const warnings: string[] = [];

  const authOk = isRealSecret(process.env.AUTH_SECRET, 16);
  const encOk = isRealSecret(process.env.PAYMENT_ENCRYPTION_KEY, 16);
  if (!authOk) missingRequired.push('AUTH_SECRET');
  if (!encOk) missingRequired.push('PAYMENT_ENCRYPTION_KEY');

  const cronOk = isRealSecret(process.env.CRON_SECRET, 16);
  if (!cronOk) missingRequired.push('CRON_SECRET');

  const sbUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const sbService = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const storageOk =
    Boolean(sbUrl && sbUrl.startsWith('https://') && !sbUrl.includes('[YOUR-')) &&
    isRealSecret(sbService, 20);
  if (!storageOk) {
    missingRequired.push('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
  }

  const dbUrl = (process.env.DATABASE_URL || '').trim();
  const dbOk = dbUrl.startsWith('postgres://') || dbUrl.startsWith('postgresql://');
  if (!dbOk) {
    missingRequired.push('DATABASE_URL (PostgreSQL connection string)');
  } else {
    if (dbUrl.includes('.supabase.co:5432')) {
      warnings.push(
        'DATABASE_URL uses direct IPv6 db.<ref>.supabase.co:5432 which times out from IPv4 Vercel serverless functions. Switch DATABASE_URL to the Supavisor Transaction Pooler host on port 6543.'
      );
    } else if (dbUrl.includes('pooler.supabase.com:5432')) {
      warnings.push(
        'DATABASE_URL uses Session Pooler port 5432. Switch production DATABASE_URL to Supavisor Transaction Pooler port 6543 for serverless concurrency.'
      );
    }
  }

  const appUrl = (process.env.NEXT_PUBLIC_APP_URL || '').trim();
  const appUrlHttps = appUrl.startsWith('https://') && !appUrl.includes('yourdomain.com');
  if (!appUrlHttps) {
    missingRequired.push('NEXT_PUBLIC_APP_URL (https://...)');
  }

  const resendOk = isRealSecret(process.env.RESEND_API_KEY, 12);
  const emailWebhookSecretOk = isRealSecret(process.env.RESEND_WEBHOOK_SECRET, 10);
  const smtpOk = Boolean(
    (process.env.SMTP_HOST || '').trim() &&
      (process.env.SMTP_USER || '').trim() &&
      (process.env.SMTP_PASS || '').trim()
  );
  const emailOk = resendOk || smtpOk;
  if (!emailOk) {
    missingRequired.push('RESEND_API_KEY or SMTP_HOST/SMTP_USER/SMTP_PASS');
  } else if (resendOk && !emailWebhookSecretOk) {
    warnings.push(
      'RESEND_WEBHOOK_SECRET is unset or placeholder; /api/webhooks/email/resend fails closed (HTTP 503), so Resend delivery/bounce/complaint tracking webhooks are disabled while outbound sending remains active.'
    );
  }

  const gnvPsPub = (process.env.GNV_PAYSTACK_PUBLIC_KEY || '').trim();
  const gnvPsSec = (process.env.GNV_PAYSTACK_SECRET_KEY || '').trim();
  const psPubValid = gnvPsPub.startsWith('pk_test_') || gnvPsPub.startsWith('pk_live_');
  const psSecValid = gnvPsSec.startsWith('sk_test_') || gnvPsSec.startsWith('sk_live_');
  const psModesMatch = !psPubValid || !psSecValid || (gnvPsPub.startsWith('pk_live_') === gnvPsSec.startsWith('sk_live_'));
  const gnvPaystackReady = psPubValid && psSecValid && psModesMatch;
  if (!psPubValid || !psSecValid) {
    missingRequired.push('GNV_PAYSTACK_PUBLIC_KEY + GNV_PAYSTACK_SECRET_KEY');
  } else if (!psModesMatch) {
    missingRequired.push('GNV_PAYSTACK_PUBLIC_KEY / GNV_PAYSTACK_SECRET_KEY mode mismatch (both must be test or both live)');
  }

  const gnvPsWebhook = (process.env.GNV_PAYSTACK_WEBHOOK_SECRET || '').trim();
  if (gnvPsWebhook.startsWith('whsec_')) {
    warnings.push(
      'GNV_PAYSTACK_WEBHOOK_SECRET uses a whsec_ prefix; Paystack signs x-paystack-signature using GNV_PAYSTACK_SECRET_KEY (sk_live_/sk_test_). Verify webhook signatures or move whsec_ to RESEND_WEBHOOK_SECRET if it came from Resend.'
    );
  } else if (gnvPsWebhook && gnvPsSec && gnvPsWebhook !== gnvPsSec) {
    warnings.push(
      'GNV_PAYSTACK_WEBHOOK_SECRET differs from GNV_PAYSTACK_SECRET_KEY; confirm Paystack signs webhooks with the configured secret.'
    );
  }
  if ((process.env.PAYSTACK_SECRET_KEY || '').trim()) {
    warnings.push('Legacy PAYSTACK_SECRET_KEY is set alongside GNV_PAYSTACK_SECRET_KEY; leave PAYSTACK_SECRET_KEY empty in Vercel Production.');
  }

  const pubBucket = (process.env.BUSINESS_ASSETS_STORAGE_BUCKET || process.env.PUBLIC_ASSETS_STORAGE_BUCKET || 'business-assets-public').trim();
  const guestBucket = (process.env.GUEST_ID_STORAGE_BUCKET || 'guest-ids-private').trim();
  const privBucket = (process.env.PRIVATE_DOCS_STORAGE_BUCKET || 'private-docs').trim();
  if (pubBucket === guestBucket || pubBucket === privBucket) {
    missingRequired.push('Public asset storage bucket must be separate from private buckets');
  }

  let schedulerConfigPresent = false;
  try {
    const vj = path.resolve(process.cwd(), 'vercel.json');
    if (fs.existsSync(vj)) {
      const parsed = JSON.parse(fs.readFileSync(vj, 'utf8')) as { crons?: Array<{ path: string }> };
      const paths = new Set((parsed.crons || []).map((c) => c.path));
      schedulerConfigPresent =
        paths.has('/api/cron/closing') &&
        paths.has('/api/cron/menus') &&
        paths.has('/api/cron/subscriptions') &&
        paths.has('/api/cron/emails') &&
        paths.has('/api/cron/retention') &&
        paths.has('/api/cron/refund-recovery');
    }
  } catch {
    schedulerConfigPresent = false;
  }
  if (!schedulerConfigPresent) {
    warnings.push('vercel.json cron schedule definitions missing or incomplete.');
  }

  if (dbUrl.includes('postgres.') && !dbUrl.includes('hos_app_pool') && !dbUrl.includes('hospitality_app')) {
    warnings.push(
      'DATABASE_URL connects as pooler postgres role; switch production DATABASE_URL to restricted hos_app_pool on port 6543 with ENFORCE_RESTRICTED_DB_ROLE=true.'
    );
  }
  if (process.env.ENFORCE_RESTRICTED_DB_ROLE?.trim().toLowerCase() !== 'true') {
    warnings.push('ENFORCE_RESTRICTED_DB_ROLE is not set to true.');
  }
  if (!isRealSecret(process.env.LICENCE_SIGNING_SECRET, 16)) {
    warnings.push('Dedicated LICENCE_SIGNING_SECRET is not set; falling back to AUTH_SECRET.');
  }

  const readyForProductionLaunch = missingRequired.length === 0;
  const readyForRealCustomerPayments =
    authOk && encOk && cronOk && storageOk && dbOk && appUrlHttps;

  return {
    checkedAt: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
    readyForProductionLaunch,
    readyForRealCustomerPayments,
    verdict: readyForProductionLaunch ? 'GO' : 'NO_GO',
    missingRequired,
    warnings,
    checks: {
      securitySecretsConfigured: authOk && encOk,
      cronSecretConfigured: cronOk,
      persistentStorageConfigured: storageOk,
      databaseConfigured: dbOk,
      databaseRlsRoleEnforced:
        dbOk &&
        process.env.ENFORCE_RESTRICTED_DB_ROLE?.trim().toLowerCase() === 'true' &&
        (dbUrl.includes('hos_app_pool') || dbUrl.includes('hospitality_app') || !dbUrl.includes('postgres.')),
      publicAppUrlHttps: appUrlHttps,
      emailDeliveryConfigured: emailOk,
      emailWebhookSecretConfigured: emailWebhookSecretOk,
      gnvSubscriptionGatewayConfigured: gnvPaystackReady,
      schedulerConfigPresent,
      paymentOwnershipSeparationEnforced: true,
      governmentIdentityApiConnected: false,
    },
  };
}
