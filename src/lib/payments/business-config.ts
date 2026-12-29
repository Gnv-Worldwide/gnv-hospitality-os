import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { encryptSecret, maskSecret, decryptSecret } from '@/lib/auth/crypto';
import { recordAuditLog } from '@/lib/domain/audit';
import { DomainError, safeJsonParse } from '@/lib/utils/format';
import { GatewayConfigRow, GatewayProviderId, getPaymentGatewayAdapter } from './providers';
import {
  assertGatewayActiveOrThrow,
  getCentralizedGatewayControlState,
} from './gateway-control';

export type PaymentMethodKey =
  | 'paystack'
  | 'flutterwave'
  | 'bank_transfer'
  | 'virtual_account'
  | 'cash'
  | 'pos_card'
  | 'charge_to_room';

export const ALL_PAYMENT_METHODS: Array<{
  key: PaymentMethodKey;
  defaultDisplayName: string;
  defaultEnabled: boolean;
}> = [
  { key: 'paystack', defaultDisplayName: 'Paystack Online (Card / Transfer)', defaultEnabled: true },
  { key: 'bank_transfer', defaultDisplayName: 'Direct Bank Transfer', defaultEnabled: true },
  { key: 'virtual_account', defaultDisplayName: 'Dedicated Virtual Bank Account', defaultEnabled: false },
  { key: 'pos_card', defaultDisplayName: 'POS / Card Terminal', defaultEnabled: true },
  { key: 'cash', defaultDisplayName: 'Pay at Counter / Cash', defaultEnabled: true },
  { key: 'charge_to_room', defaultDisplayName: 'Charge to Verified Hotel Room', defaultEnabled: true },
];

export async function ensureDefaultBusinessPaymentMethods(db: DbClient, businessId: string): Promise<void> {
  const cleanBusinessId = String(businessId || '').trim();
  if (!cleanBusinessId) {
    throw new DomainError('Business not found', 404);
  }

  const businessExists = (await db
    .prepare(`SELECT id FROM businesses WHERE id = ?`)
    .get(cleanBusinessId)) as { id: string } | undefined;
  if (!businessExists) {
    throw new DomainError('Business not found', 404);
  }

  const existing = (await db
    .prepare(`SELECT method_key FROM business_payment_methods WHERE business_id = ?`)
    .all(cleanBusinessId)) as Array<{ method_key: string }>;
  const existingSet = new Set(existing.map((r) => r.method_key));

  for (const m of ALL_PAYMENT_METHODS) {
    if (!existingSet.has(m.key)) {
      await db
        .prepare(
          `INSERT INTO business_payment_methods (business_id, method_key, is_enabled, display_name, config_json)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(cleanBusinessId, m.key, m.defaultEnabled ? 1 : 0, m.defaultDisplayName, '{}');
    }
  }
}

export async function isBusinessPaymentMethodEnabled(
  db: DbClient,
  businessId: string,
  methodKey: PaymentMethodKey
): Promise<boolean> {
  await ensureDefaultBusinessPaymentMethods(db, businessId);
  const row = (await db
    .prepare(`SELECT is_enabled FROM business_payment_methods WHERE business_id = ? AND method_key = ?`)
    .get(businessId, methodKey)) as { is_enabled: number } | undefined;
  return Number(row?.is_enabled ?? 1) === 1;
}

export async function resolveDestinationBankAccount(
  db: DbClient,
  businessId: string,
  purpose: 'main' | 'accommodation' | 'restaurant' | 'bar' | 'operational' = 'main',
  branchId?: string | null
): Promise<Record<string, unknown> | undefined> {
  const branchClause = branchId ? `AND (branch_id = ? OR branch_id IS NULL)` : '';
  const branchOrder = branchId ? `CASE WHEN branch_id = ? THEN 0 ELSE 1 END, ` : '';

  const exactArgs: unknown[] = branchId ? [businessId, purpose, branchId, branchId] : [businessId, purpose];
  const exactPurpose = (await db
    .prepare(
      `SELECT * FROM business_bank_accounts
       WHERE business_id = ? AND is_active = 1 AND purpose = ? ${branchClause}
       ORDER BY ${branchOrder}is_default DESC, created_at ASC LIMIT 1`
    )
    .get(...exactArgs)) as Record<string, unknown> | undefined;
  if (exactPurpose) return exactPurpose;

  const fallbackArgs: unknown[] = branchId ? [businessId, branchId, branchId] : [businessId];
  return (await db
    .prepare(
      `SELECT * FROM business_bank_accounts
       WHERE business_id = ? AND is_active = 1 ${branchClause}
       ORDER BY ${branchOrder}is_default DESC, (CASE WHEN purpose = 'main' THEN 0 ELSE 1 END), created_at ASC LIMIT 1`
    )
    .get(...fallbackArgs)) as Record<string, unknown> | undefined;
}

export async function getPublicCheckoutPaymentConfig(db: DbClient, businessId: string) {
  const cleanBusinessId = String(businessId || '').trim();
  if (!cleanBusinessId) {
    throw new DomainError('Business not found', 404);
  }

  const biz = (await db
    .prepare(`SELECT id, name, slug, currency FROM businesses WHERE id = ? AND status = 'active'`)
    .get(cleanBusinessId)) as { id: string; name: string; slug: string; currency: string } | undefined;
  if (!biz) throw new DomainError('Business not found', 404);

  await ensureDefaultBusinessPaymentMethods(db, cleanBusinessId);

  const methodRows = (await db
    .prepare(`SELECT method_key, is_enabled, display_name, config_json FROM business_payment_methods WHERE business_id = ?`)
    .all(cleanBusinessId)) as Array<{ method_key: string; is_enabled: number; display_name: string; config_json: string }>;

  const providerConfigs = (await db
    .prepare(
      `SELECT provider, public_key, is_enabled, mode, connection_status, supports_virtual_accounts
       FROM payment_provider_configs WHERE business_id = ?`
    )
    .all(cleanBusinessId)) as Array<{
    provider: GatewayProviderId;
    public_key: string;
    is_enabled: number;
    mode: 'test' | 'live';
    connection_status: string;
    supports_virtual_accounts: number;
  }>;

  const bankAccounts = (await db
    .prepare(
      `SELECT id, bank_name, account_name, account_number, account_type, currency, purpose, is_default, verification_status
       FROM business_bank_accounts
       WHERE business_id = ? AND is_active = 1
       ORDER BY is_default DESC, created_at ASC`
    )
    .all(cleanBusinessId)) as Array<Record<string, unknown>>;

  const paystackCfg = providerConfigs.find((p) => p.provider === 'paystack');
  const flwCfg = providerConfigs.find((p) => p.provider === 'flutterwave');
  const gatewayControl = await getCentralizedGatewayControlState(db);
  const flwAccessible = gatewayControl.flutterwave.customerAccessible;

  const methods = methodRows
    .filter((m) => m.method_key !== 'flutterwave' || flwAccessible)
    .map((m) => ({
      key: m.method_key as PaymentMethodKey,
      enabled:
        Number(m.is_enabled) === 1 &&
        (m.method_key !== 'bank_transfer' || bankAccounts.length > 0) &&
        (m.method_key !== 'flutterwave' || flwAccessible),
      displayName: m.display_name,
      mode:
        m.method_key === 'paystack'
          ? paystackCfg?.mode || 'test'
          : m.method_key === 'flutterwave'
            ? flwCfg?.mode || 'test'
            : undefined,
      publicKey:
        m.method_key === 'paystack'
          ? paystackCfg?.public_key || ''
          : m.method_key === 'flutterwave' && flwAccessible
            ? flwCfg?.public_key || ''
            : undefined,
    }));

  return {
    business: biz,
    methods,
    bankAccounts,
    defaultBankAccount: bankAccounts.find((b) => Number(b.is_default) === 1) || bankAccounts[0] || null,
    supportsVirtualAccount:
      methods.some((m) => m.key === 'virtual_account' && m.enabled) ||
      Boolean(paystackCfg?.supports_virtual_accounts),
  };
}

export async function getManagerPaymentSettings(db: DbClient, businessId: string) {
  const gatewayControl = await getCentralizedGatewayControlState(db);
  const activeProviderIds: GatewayProviderId[] = gatewayControl.flutterwave.enabled
    ? ['paystack', 'flutterwave']
    : ['paystack'];

  const run = async (exec: DbClient) => {
    await ensureDefaultBusinessPaymentMethods(exec, businessId);

    const biz = (await exec
      .prepare(`SELECT id, name, slug, currency FROM businesses WHERE id = ?`)
      .get(businessId)) as { id: string; name: string; slug: string; currency: string };

    const gwRaw = (await exec
      .prepare(`SELECT * FROM payment_provider_configs WHERE business_id = ?`)
      .all(businessId)) as unknown as GatewayConfigRow[];

    const gateways = activeProviderIds.map((provider) => {
      const row = gwRaw.find((r) => r.provider === provider);
      const decSecret = decryptSecret(row?.secret_key_encrypted);
      const decEnc = decryptSecret(row?.encryption_key_encrypted);
      const decWh = decryptSecret(row?.webhook_secret_encrypted);
      return {
        provider,
        publicKey: row?.public_key || '',
        hasSecretKey: Boolean(decSecret),
        secretMask: maskSecret(decSecret),
        hasEncryptionKey: Boolean(decEnc),
        hasWebhookSecret: Boolean(decWh),
        isEnabled: Boolean(row?.is_enabled),
        mode: (row?.mode || 'test') as 'test' | 'live',
        connectionStatus: row?.connection_status || 'disconnected',
        merchantName: row?.merchant_name || '',
        merchantEmail: row?.merchant_email || '',
        merchantId: row?.merchant_id || '',
        supportsVirtualAccounts: Boolean(row?.supports_virtual_accounts),
        lastVerifiedAt: (row as unknown as Record<string, unknown>)?.last_verified_at || null,
        lastTransactionAt: (row as unknown as Record<string, unknown>)?.last_transaction_at || null,
      };
    });

    const bankAccounts = await exec
      .prepare(
        `SELECT bba.*, br.name AS branch_name
         FROM business_bank_accounts bba
         LEFT JOIN branches br ON br.id = bba.branch_id
         WHERE bba.business_id = ?
         ORDER BY bba.is_active DESC, bba.is_default DESC, bba.created_at DESC`
      )
      .all(businessId);

    const methods = await exec
      .prepare(
        gatewayControl.flutterwave.customerAccessible
          ? `SELECT * FROM business_payment_methods WHERE business_id = ? ORDER BY method_key ASC`
          : `SELECT * FROM business_payment_methods WHERE business_id = ? AND method_key != 'flutterwave' ORDER BY method_key ASC`
      )
      .all(businessId);

    const pendingTransfers = await exec
      .prepare(
        `SELECT bts.*, bba.bank_name, bba.account_number, bba.account_name, o.order_ref, r.booking_ref
         FROM bank_transfer_submissions bts
         LEFT JOIN business_bank_accounts bba ON bba.id = bts.bank_account_id
         LEFT JOIN orders o ON o.id = bts.order_id
         LEFT JOIN reservations r ON r.id = bts.reservation_id
         WHERE bts.business_id = ?
         ORDER BY CASE bts.status WHEN 'awaiting_verification' THEN 0 ELSE 1 END, bts.created_at DESC LIMIT 80`
      )
      .all(businessId);

    const virtualAccounts = await exec
      .prepare(
        `SELECT * FROM virtual_payment_accounts WHERE business_id = ? ORDER BY created_at DESC LIMIT 60`
      )
      .all(businessId);

    const paymentHistory = await exec
      .prepare(
        `SELECT p.*, f.folio_ref, f.customer_name, d.name AS department_name, br.name AS branch_name,
                bba.bank_name AS dest_bank_name, bba.account_number AS dest_account_number
         FROM payments p
         LEFT JOIN customer_folios f ON f.id = p.folio_id
         LEFT JOIN departments d ON d.id = p.department_id
         LEFT JOIN branches br ON br.id = p.branch_id
         LEFT JOIN business_bank_accounts bba ON bba.id = p.bank_account_id
         WHERE p.business_id = ?
         ORDER BY p.created_at DESC LIMIT 100`
      )
      .all(businessId);

    const platformSubscriptionLedger = await exec
      .prepare(
        `SELECT * FROM platform_subscription_ledger WHERE business_id = ? ORDER BY created_at DESC LIMIT 40`
      )
      .all(businessId);

    const recRow = (await exec
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN payment_method = 'paystack' AND payment_type IN ('payment','deposit') AND status = 'completed' THEN amount ELSE 0 END), 0) AS paystack_total,
           COALESCE(SUM(CASE WHEN payment_method = 'bank_transfer' AND payment_type IN ('payment','deposit') AND status = 'completed' THEN amount ELSE 0 END), 0) AS bank_transfer_total,
           COALESCE(SUM(CASE WHEN payment_method = 'virtual_account' AND payment_type IN ('payment','deposit') AND status = 'completed' THEN amount ELSE 0 END), 0) AS virtual_account_total,
           COALESCE(SUM(CASE WHEN payment_method = 'pos_card' AND payment_type IN ('payment','deposit') AND status = 'completed' THEN amount ELSE 0 END), 0) AS pos_total,
           COALESCE(SUM(CASE WHEN payment_method = 'cash' AND payment_type IN ('payment','deposit') AND status = 'completed' THEN amount ELSE 0 END), 0) AS cash_total,
           COALESCE(SUM(platform_fee_amount), 0) AS platform_fees_total
         FROM payments WHERE business_id = ?`
      )
      .get(businessId)) as Record<string, number>;

    const profilePrefRow = (await exec
      .prepare(`SELECT ordering_preferences_json FROM business_profiles WHERE business_id = ? LIMIT 1`)
      .get(businessId)) as { ordering_preferences_json?: string } | undefined;
    const orderingPrefs = safeJsonParse<Record<string, unknown>>(profilePrefRow?.ordering_preferences_json, {});
    const savedAlertPrefs = (orderingPrefs.paymentAlerts || {}) as Record<string, unknown>;
    const notificationPrefs = {
      instantPaidAlert: savedAlertPrefs.instantPaidAlert !== false,
      bankTransferSubmittedAlert: savedAlertPrefs.bankTransferSubmittedAlert !== false,
      dailyPayoutSummaryEmail: savedAlertPrefs.dailyPayoutSummaryEmail !== false,
      failedWebhookAlert: savedAlertPrefs.failedWebhookAlert !== false,
    };

    return {
      business: biz,
      gateways,
      gatewayControl,
      dormantGateways: gatewayControl.flutterwave.enabled
        ? []
        : [
            {
              provider: 'flutterwave' as const,
              integrated: true,
              enabled: false,
              status: 'dormant' as const,
              message: gatewayControl.flutterwave.notice,
            },
          ],
      bankAccounts,
      methods,
      pendingTransfers,
      virtualAccounts,
      paymentHistory,
      platformSubscriptionLedger,
      reconciliation: recRow,
      notificationPrefs,
    };
  };
  if (db.dialect === 'postgres' && !db.rlsContext) {
    return withTenantTransaction(businessId, run);
  }
  return run(db);
}

export async function saveGatewayConfiguration(
  db: DbClient,
  params: {
    businessId: string;
    provider: GatewayProviderId;
    mode: 'test' | 'live';
    publicKey: string;
    secretKey?: string;
    encryptionKey?: string;
    webhookSecret?: string;
    isEnabled?: boolean;
    supportsVirtualAccounts?: boolean;
    actorUserId: string;
    actorName: string;
  }
) {
  await assertGatewayActiveOrThrow(db, params.provider, {
    channel: 'tenant_gateway_config',
    businessId: params.businessId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
  });

  const existing = (await (db.dialect === 'postgres' && !db.rlsContext
    ? withTenantTransaction(params.businessId, (tx) =>
        tx.prepare(`SELECT * FROM payment_provider_configs WHERE business_id = ? AND provider = ?`).get(params.businessId, params.provider)
      )
    : db
        .prepare(`SELECT * FROM payment_provider_configs WHERE business_id = ? AND provider = ?`)
        .get(params.businessId, params.provider))) as GatewayConfigRow | undefined;

  const resolvedPublicKey = params.publicKey.trim() || existing?.public_key || '';
  const resolvedSecret = params.secretKey?.trim() || decryptSecret(existing?.secret_key_encrypted);
  const resolvedEncKey = params.encryptionKey?.trim() || decryptSecret(existing?.encryption_key_encrypted);
  const resolvedWebhookSecret = params.webhookSecret?.trim() || decryptSecret(existing?.webhook_secret_encrypted);

  const adapter = getPaymentGatewayAdapter(params.provider);
  const validation = await adapter.validateCredentials({
    provider: params.provider,
    mode: params.mode,
    publicKey: resolvedPublicKey,
    secretKey: resolvedSecret,
    encryptionKey: resolvedEncKey,
  });

  if (!validation.valid) {
    throw new DomainError(validation.message, 400, 'INVALID_GATEWAY_CREDENTIALS');
  }

  const secretEncrypted = encryptSecret(resolvedSecret);
  const encKeyEncrypted = resolvedEncKey ? encryptSecret(resolvedEncKey) : '';
  const webhookEncrypted = resolvedWebhookSecret ? encryptSecret(resolvedWebhookSecret) : '';
  const isEnabled = params.isEnabled !== undefined ? (params.isEnabled ? 1 : 0) : 1;
  const now = nowIso();

  await withTenantTransaction(params.businessId, async (tx) => {
    if (existing) {
      await tx
        .prepare(
          `UPDATE payment_provider_configs
           SET public_key = ?, secret_key_encrypted = ?, encryption_key_encrypted = ?, webhook_secret_encrypted = ?,
               is_enabled = ?, mode = ?, connection_status = ?, merchant_name = ?, merchant_email = ?, merchant_id = ?,
               supports_virtual_accounts = ?, last_verified_at = ?, disconnected_at = NULL, updated_at = datetime('now')
           WHERE id = ?`
        )
        .run(
          resolvedPublicKey,
          secretEncrypted,
          encKeyEncrypted,
          webhookEncrypted,
          isEnabled,
          params.mode,
          validation.connectionStatus,
          validation.merchantName,
          validation.merchantEmail,
          validation.merchantId,
          params.supportsVirtualAccounts ?? validation.supportsVirtualAccounts ? 1 : 0,
          now,
          existing.id
        );
    } else {
      await tx
        .prepare(
          `INSERT INTO payment_provider_configs
           (id, business_id, provider, public_key, secret_key_encrypted, encryption_key_encrypted, webhook_secret_encrypted,
            is_enabled, mode, connection_status, merchant_name, merchant_email, merchant_id, supports_virtual_accounts, last_verified_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newId('pgw'),
          params.businessId,
          params.provider,
          resolvedPublicKey,
          secretEncrypted,
          encKeyEncrypted,
          webhookEncrypted,
          isEnabled,
          params.mode,
          validation.connectionStatus,
          validation.merchantName,
          validation.merchantEmail,
          validation.merchantId,
          params.supportsVirtualAccounts ?? validation.supportsVirtualAccounts ? 1 : 0,
          now
        );
    }

    await ensureDefaultBusinessPaymentMethods(tx, params.businessId);
    await tx
      .prepare(
        `UPDATE business_payment_methods SET is_enabled = ?, updated_at = datetime('now') WHERE business_id = ? AND method_key = ?`
      )
      .run(isEnabled, params.businessId, params.provider);

    await recordAuditLog(tx, {
      businessId: params.businessId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'payment_gateway_credentials_updated',
      entityType: 'payment_provider_config',
      entityId: `${params.businessId}:${params.provider}`,
      previousValue: existing
        ? { mode: existing.mode, isEnabled: Boolean(existing.is_enabled), connectionStatus: existing.connection_status }
        : null,
      newValue: {
        provider: params.provider,
        mode: params.mode,
        isEnabled: Boolean(isEnabled),
        connectionStatus: validation.connectionStatus,
        merchantId: validation.merchantId,
        secretMask: maskSecret(resolvedSecret),
      },
    });
  });

  return validation;
}

export async function disconnectGatewayConfig(
  db: DbClient,
  params: { businessId: string; provider: GatewayProviderId; actorUserId: string; actorName: string }
): Promise<void> {
  if (db.dialect === 'postgres' && !db.rlsContext) {
    return withTenantTransaction(params.businessId, (tx) => disconnectGatewayConfig(tx, params));
  }
  await db
    .prepare(
      `UPDATE payment_provider_configs
       SET public_key = '', secret_key_encrypted = '', encryption_key_encrypted = '', webhook_secret_encrypted = '',
           is_enabled = 0, connection_status = 'disconnected', merchant_name = '', merchant_id = '', disconnected_at = datetime('now'),
           updated_at = datetime('now')
       WHERE business_id = ? AND provider = ?`
    )
    .run(params.businessId, params.provider);

  await ensureDefaultBusinessPaymentMethods(db, params.businessId);
  await db
    .prepare(
      `UPDATE business_payment_methods SET is_enabled = 0, updated_at = datetime('now') WHERE business_id = ? AND method_key = ?`
    )
    .run(params.businessId, params.provider);

  await recordAuditLog(db, {
    businessId: params.businessId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'payment_gateway_disconnected',
    entityType: 'payment_provider_config',
    entityId: `${params.businessId}:${params.provider}`,
  });
}
