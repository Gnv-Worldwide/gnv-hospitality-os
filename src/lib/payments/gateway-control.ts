import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withPlatformAdminTransaction } from '@/lib/db/client';
import { decryptSecret, encryptSecret, getEncryptionAesKey, maskSecret } from '@/lib/auth/crypto';
import { AuthError } from '@/lib/auth/errors';
import { recordAuditLog } from '@/lib/domain/audit';
import { DomainError, safeJsonParse } from '@/lib/utils/format';

export type GatewayProviderId = 'paystack' | 'flutterwave';

export const FLUTTERWAVE_DORMANT_NOTICE =
  'Flutterwave integration is prepared but currently inactive. Contact GNV platform administration for activation.';

export const GATEWAY_CONTROL_SETTINGS_KEY = 'gnv_platform_gateway_control';
export const FLUTTERWAVE_ACTIVATION_CONFIRMATION_PHRASE = 'ACTIVATE FLUTTERWAVE';

export interface StoredFlutterwaveControlRecord {
  credentialsConfigured?: boolean;
  credentialsVerified?: boolean;
  testModeValidated?: boolean;
  testModeValidatedAt?: string | null;
  testModeValidatedBy?: string | null;
  readinessChecksPassed?: boolean;
  readinessChecksPassedAt?: string | null;
  readinessChecks?: string[];
  explicitlyEnabled?: boolean;
  mode?: 'test' | 'live';
  activatedByUserId?: string | null;
  activatedByName?: string | null;
  activatedAt?: string | null;
  deactivatedByUserId?: string | null;
  deactivatedAt?: string | null;
  lastRejectedAttemptAt?: string | null;
}

export interface CentralizedGatewayControlState {
  paystack: {
    provider: 'paystack';
    integrated: true;
    enabled: true;
    status: 'active';
    productionReady: boolean;
    customerAccessible: true;
    webhookProcessingEnabled: true;
  };
  flutterwave: {
    provider: 'flutterwave';
    integrated: true;
    enabled: boolean;
    status: 'dormant' | 'active';
    customerAccessible: boolean;
    webhookProcessingEnabled: boolean;
    credentialsConfigured: boolean;
    credentialsVerified: boolean;
    testModeValidated: boolean;
    readinessChecksPassed: boolean;
    explicitlyEnabled: boolean;
    mode: 'test' | 'live';
    activatedByUserId: string | null;
    activatedByName: string | null;
    activatedAt: string | null;
    notice: string;
  };
}

interface StoredGatewayConfigMap {
  paystack?: {
    provider: 'paystack';
    mode: 'test' | 'live';
    publicKey: string;
    secretKeyEncrypted: string;
    webhookSecretEncrypted?: string;
    connectionStatus?: string;
    lastVerifiedAt?: string;
  };
  flutterwave?: {
    provider: 'flutterwave';
    mode: 'test' | 'live';
    publicKey: string;
    secretKeyEncrypted: string;
    encryptionKeyEncrypted?: string;
    webhookSecretEncrypted?: string;
    connectionStatus?: string;
    lastVerifiedAt?: string;
  };
}

async function runGatewayControlReadOrWrite<T>(
  db: DbClient,
  fn: (exec: DbClient) => Promise<T>
): Promise<T> {
  if (db.dialect === 'postgres' && db.rlsContext !== 'platform') {
    return withPlatformAdminTransaction('gnv_gateway_control', fn);
  }
  return fn(db);
}

async function loadGatewayControlRecord(exec: DbClient): Promise<{
  control: StoredFlutterwaveControlRecord;
  gateways: StoredGatewayConfigMap;
}> {
  const rows = (await exec
    .prepare(
      `SELECT key, value_json FROM platform_settings
       WHERE key IN ('gnv_platform_gateway_control', 'gnv_gateway_config')`
    )
    .all()) as Array<{ key: string; value_json: string }>;

  const controlRow = rows.find((r) => r.key === GATEWAY_CONTROL_SETTINGS_KEY);
  const gwRow = rows.find((r) => r.key === 'gnv_gateway_config');

  return {
    control: controlRow ? safeJsonParse<StoredFlutterwaveControlRecord>(controlRow.value_json, {}) : {},
    gateways: gwRow ? safeJsonParse<StoredGatewayConfigMap>(gwRow.value_json, {}) : {},
  };
}

async function upsertPlatformSetting(
  exec: DbClient,
  key: string,
  value: unknown,
  actorUserId: string,
  updatedAt: string
): Promise<void> {
  const existing = await exec.prepare(`SELECT key FROM platform_settings WHERE key = ?`).get(key);
  if (existing) {
    await exec
      .prepare(`UPDATE platform_settings SET value_json = ?, updated_by_user_id = ?, updated_at = ? WHERE key = ?`)
      .run(JSON.stringify(value), actorUserId, updatedAt, key);
  } else {
    await exec
      .prepare(
        `INSERT INTO platform_settings (key, value_json, updated_by_user_id, updated_at) VALUES (?, ?, ?, ?)`
      )
      .run(key, JSON.stringify(value), actorUserId, updatedAt);
  }
}

/**
 * Evaluates centralized gateway control state.
 * Paystack is active; Flutterwave remains strictly DORMANT unless every prerequisite gate
 * (configured, verified, test-mode validated, readiness passed) and explicit Root Admin activation hold.
 */
export async function getCentralizedGatewayControlState(
  db: DbClient
): Promise<CentralizedGatewayControlState> {
  const { control, gateways } = await runGatewayControlReadOrWrite(db, loadGatewayControlRecord);

  const paystackEnvSecret = (process.env.GNV_PAYSTACK_SECRET_KEY || '').trim();
  const paystackDbSecret = decryptSecret(gateways.paystack?.secretKeyEncrypted);
  const paystackReady = Boolean(
    (paystackDbSecret && !paystackDbSecret.includes('demo') && !paystackDbSecret.includes('sandbox')) ||
      (paystackEnvSecret && !paystackEnvSecret.includes('demo') && !paystackEnvSecret.includes('sandbox'))
  );

  // Credentials added via env or DB MUST NOT auto-activate Flutterwave.
  const flwSecretStored = decryptSecret(gateways.flutterwave?.secretKeyEncrypted);
  const flwWebhookStored = decryptSecret(gateways.flutterwave?.webhookSecretEncrypted);
  const credentialsConfigured = Boolean(
    control.credentialsConfigured &&
      gateways.flutterwave?.publicKey &&
      flwSecretStored &&
      flwWebhookStored
  );
  const credentialsVerified = Boolean(
    credentialsConfigured &&
      control.credentialsVerified &&
      gateways.flutterwave?.connectionStatus === 'verified'
  );
  const testModeValidated = Boolean(credentialsVerified && control.testModeValidated);
  const readinessChecksPassed = Boolean(testModeValidated && control.readinessChecksPassed);
  const explicitlyEnabled = Boolean(
    readinessChecksPassed &&
      control.explicitlyEnabled === true &&
      control.activatedByUserId &&
      control.activatedAt
  );

  return {
    paystack: {
      provider: 'paystack',
      integrated: true,
      enabled: true,
      status: 'active',
      productionReady: paystackReady,
      customerAccessible: true,
      webhookProcessingEnabled: true,
    },
    flutterwave: {
      provider: 'flutterwave',
      integrated: true,
      enabled: explicitlyEnabled,
      status: explicitlyEnabled ? 'active' : 'dormant',
      customerAccessible: explicitlyEnabled,
      webhookProcessingEnabled: explicitlyEnabled,
      credentialsConfigured,
      credentialsVerified,
      testModeValidated,
      readinessChecksPassed,
      explicitlyEnabled,
      mode: gateways.flutterwave?.mode === 'live' ? 'live' : control.mode === 'live' ? 'live' : 'test',
      activatedByUserId: control.activatedByUserId || null,
      activatedByName: control.activatedByName || null,
      activatedAt: control.activatedAt || null,
      notice: FLUTTERWAVE_DORMANT_NOTICE,
    },
  };
}

export async function logRejectedGatewayAttempt(
  db: DbClient,
  params: {
    provider: string;
    channel: string;
    businessId?: string | null;
    actorUserId?: string | null;
    actorName?: string | null;
    reason: string;
  }
): Promise<void> {
  console.warn('[Gateway Control] Rejected gateway request', {
    provider: params.provider,
    channel: params.channel,
    businessId: params.businessId || null,
    reason: params.reason,
  });

  try {
    const safeMetadata = {
      provider: params.provider,
      channel: params.channel,
      businessId: params.businessId || null,
      reason: params.reason,
    };
    if (db.dialect === 'postgres' && (!db.rlsContext || db.rlsContext === 'customer' || db.rlsContext === 'rider')) {
      await db
        .prepare(`SELECT public.auth_record_system_audit_log(?, NULL, NULL, ?, ?, ?, ?, ?, NULL, ?, '', '')`)
        .get(
          newId('aud'),
          params.actorUserId ?? null,
          params.actorName || 'Payment Gateway Guard',
          'dormant_gateway_request_rejected',
          'payment_gateway',
          params.provider,
          JSON.stringify(safeMetadata)
        );
      return;
    }
    await recordAuditLog(db, {
      businessId: params.businessId ?? null,
      actorUserId: params.actorUserId ?? null,
      actorName: params.actorName || 'Payment Gateway Guard',
      action: 'dormant_gateway_request_rejected',
      entityType: 'payment_gateway',
      entityId: params.provider,
      newValue: safeMetadata,
    });
  } catch {
    // Non-blocking audit logging; never fail the protective 400/403 rejection itself
  }
}

/**
 * Backend-enforced runtime gate for Paystack and Flutterwave operations.
 * Rejects any initialization, verification, refund, credential resolution, or webhook for dormant providers.
 */
export async function assertGatewayActiveOrThrow(
  db: DbClient,
  provider: GatewayProviderId | string,
  context: {
    channel: string;
    businessId?: string | null;
    actorUserId?: string | null;
    actorName?: string | null;
  }
): Promise<void> {
  if (provider === 'paystack') return;

  if (provider !== 'flutterwave') {
    throw new DomainError(`Unsupported payment gateway provider: ${provider}.`, 400, 'UNSUPPORTED_GATEWAY');
  }

  const state = await getCentralizedGatewayControlState(db);
  if (!state.flutterwave.enabled) {
    await logRejectedGatewayAttempt(db, {
      provider: 'flutterwave',
      channel: context.channel,
      businessId: context.businessId,
      actorUserId: context.actorUserId,
      actorName: context.actorName,
      reason: 'Flutterwave gateway is dormant',
    });
    throw new DomainError(FLUTTERWAVE_DORMANT_NOTICE, 400, 'GATEWAY_DORMANT');
  }
}

export async function assertRootGatewayAuthorityOrThrow(
  db: DbClient,
  caller: { isRootAdmin: boolean; userId: string; fullName: string },
  attemptedAction: string
): Promise<void> {
  if (caller.isRootAdmin) return;
  await logRejectedGatewayAttempt(db, {
    provider: 'flutterwave',
    channel: `unauthorized_root_action:${attemptedAction}`,
    actorUserId: caller.userId,
    actorName: caller.fullName,
    reason: 'Non-Root caller attempted global gateway governance action',
  });
  throw new AuthError(
    'Only Root Admin can configure, validate, or activate global payment gateways.',
    403,
    'ROOT_ADMIN_REQUIRED'
  );
}

/**
 * Step 1-3 (Root Admin only): Supply & verify Flutterwave credentials + webhook secret.
 * Explicitly keeps Flutterwave DORMANT until test-mode validation, readiness checks, and Root Admin confirmation pass.
 */
export async function configurePlatformFlutterwaveCredentials(
  db: DbClient,
  caller: { isRootAdmin: boolean; userId: string; fullName: string },
  input: {
    mode: 'test' | 'live';
    publicKey: string;
    secretKey?: string;
    encryptionKey?: string;
    webhookSecret?: string;
  }
) {
  await assertRootGatewayAuthorityOrThrow(db, caller, 'configure_flutterwave_gateway');

  const { gateways, control } = await runGatewayControlReadOrWrite(db, loadGatewayControlRecord);
  const prev = gateways.flutterwave;
  const resolvedPublic = input.publicKey.trim() || prev?.publicKey || '';
  const resolvedSecret = input.secretKey?.trim() || decryptSecret(prev?.secretKeyEncrypted);
  const resolvedEncryption = input.encryptionKey?.trim() || decryptSecret(prev?.encryptionKeyEncrypted);
  const resolvedWebhook = input.webhookSecret?.trim() || decryptSecret(prev?.webhookSecretEncrypted);

  if (!resolvedPublic || !resolvedSecret || !resolvedWebhook) {
    throw new DomainError(
      'Flutterwave Public Key, Secret Key, and Webhook Secret Hash (verif-hash) are all required.',
      400,
      'MISSING_GATEWAY_CREDENTIALS'
    );
  }

  const { getPaymentGatewayAdapter } = await import('./providers');
  const adapter = getPaymentGatewayAdapter('flutterwave');
  const validation = await adapter.validateCredentials({
    provider: 'flutterwave',
    mode: input.mode === 'live' ? 'live' : 'test',
    publicKey: resolvedPublic,
    secretKey: resolvedSecret,
    encryptionKey: resolvedEncryption,
  });

  if (!validation.valid) {
    throw new DomainError(validation.message, 400, 'INVALID_GATEWAY_CREDENTIALS');
  }

  const now = nowIso();
  const nextGateways: StoredGatewayConfigMap = {
    ...gateways,
    flutterwave: {
      provider: 'flutterwave',
      mode: input.mode === 'live' ? 'live' : 'test',
      publicKey: resolvedPublic,
      secretKeyEncrypted: encryptSecret(resolvedSecret),
      encryptionKeyEncrypted: resolvedEncryption ? encryptSecret(resolvedEncryption) : '',
      webhookSecretEncrypted: encryptSecret(resolvedWebhook),
      connectionStatus: validation.connectionStatus,
      lastVerifiedAt: now,
    },
  };

  // Saving credentials ALWAYS leaves Flutterwave DORMANT and resets downstream activation gates.
  const nextControl: StoredFlutterwaveControlRecord = {
    ...control,
    credentialsConfigured: true,
    credentialsVerified: true,
    testModeValidated: false,
    testModeValidatedAt: null,
    testModeValidatedBy: null,
    readinessChecksPassed: false,
    readinessChecksPassedAt: null,
    readinessChecks: [],
    explicitlyEnabled: false,
    mode: input.mode === 'live' ? 'live' : 'test',
    activatedByUserId: null,
    activatedByName: null,
    activatedAt: null,
  };

  await runGatewayControlReadOrWrite(db, async (exec) => {
    await upsertPlatformSetting(exec, 'gnv_gateway_config', nextGateways, caller.userId, now);
    await upsertPlatformSetting(exec, GATEWAY_CONTROL_SETTINGS_KEY, nextControl, caller.userId, now);
    await recordAuditLog(exec, {
      businessId: null,
      actorUserId: caller.userId,
      actorName: caller.fullName,
      action: 'flutterwave_credentials_configured_dormant',
      entityType: 'platform_settings',
      entityId: 'gnv_gateway_config:flutterwave',
      newValue: {
        provider: 'flutterwave',
        mode: nextControl.mode,
        status: 'dormant',
        credentialsVerified: true,
        secretMask: maskSecret(resolvedSecret),
        webhookHashConfigured: true,
      },
    });
  });

  return {
    ok: true,
    validation,
    gatewayControl: await getCentralizedGatewayControlState(db),
  };
}

/**
 * Step 4 (Root Admin only): Record completed test-mode validation before readiness/activation.
 */
export async function validatePlatformFlutterwaveTestMode(
  db: DbClient,
  caller: { isRootAdmin: boolean; userId: string; fullName: string },
  input: { testReference?: string; confirmTestModeValidated?: boolean }
) {
  await assertRootGatewayAuthorityOrThrow(db, caller, 'validate_flutterwave_test_mode');

  if (input.confirmTestModeValidated !== true) {
    throw new DomainError(
      'Explicit confirmation that Flutterwave test-mode validation succeeded is required.',
      400,
      'TEST_VALIDATION_CONFIRMATION_REQUIRED'
    );
  }

  const state = await getCentralizedGatewayControlState(db);
  if (!state.flutterwave.credentialsConfigured || !state.flutterwave.credentialsVerified) {
    throw new DomainError(
      'Configure and verify Flutterwave credentials and webhook hash before test-mode validation.',
      400,
      'PREREQUISITE_CHECK_FAILED'
    );
  }

  const { control } = await runGatewayControlReadOrWrite(db, loadGatewayControlRecord);
  const now = nowIso();
  const nextControl: StoredFlutterwaveControlRecord = {
    ...control,
    testModeValidated: true,
    testModeValidatedAt: now,
    testModeValidatedBy: caller.userId,
  };

  await runGatewayControlReadOrWrite(db, async (exec) => {
    await upsertPlatformSetting(exec, GATEWAY_CONTROL_SETTINGS_KEY, nextControl, caller.userId, now);
    await recordAuditLog(exec, {
      businessId: null,
      actorUserId: caller.userId,
      actorName: caller.fullName,
      action: 'flutterwave_test_mode_validated',
      entityType: 'platform_settings',
      entityId: GATEWAY_CONTROL_SETTINGS_KEY,
      newValue: {
        provider: 'flutterwave',
        status: state.flutterwave.status,
        testModeValidated: true,
        testReference: input.testReference ? String(input.testReference).slice(0, 64) : null,
      },
    });
  });

  return { ok: true, gatewayControl: await getCentralizedGatewayControlState(db) };
}

/**
 * Step 5 (Root Admin only): Verify production readiness checks before explicit activation.
 */
export async function verifyPlatformFlutterwaveReadiness(
  db: DbClient,
  caller: { isRootAdmin: boolean; userId: string; fullName: string }
) {
  await assertRootGatewayAuthorityOrThrow(db, caller, 'verify_flutterwave_readiness');

  const { control, gateways } = await runGatewayControlReadOrWrite(db, loadGatewayControlRecord);
  const flw = gateways.flutterwave;
  const decSecret = decryptSecret(flw?.secretKeyEncrypted);
  const decWebhook = decryptSecret(flw?.webhookSecretEncrypted);

  if (!control.credentialsConfigured || !control.credentialsVerified || !flw?.publicKey || !decSecret || !decWebhook) {
    throw new DomainError(
      'Flutterwave credentials and webhook secret hash must be verified before readiness checks can pass.',
      400,
      'PREREQUISITE_CHECK_FAILED'
    );
  }
  if (!control.testModeValidated) {
    throw new DomainError(
      'Flutterwave test-mode validation must be completed before production readiness checks.',
      400,
      'PREREQUISITE_CHECK_FAILED'
    );
  }

  // Verify strong encryption key is active
  getEncryptionAesKey();

  const isProd = process.env.NODE_ENV === 'production';
  if (isProd && flw.mode !== 'live') {
    throw new DomainError(
      'Production activation requires Flutterwave credentials configured in LIVE mode.',
      400,
      'LIVE_MODE_REQUIRED'
    );
  }

  const passedChecks = [
    'credentials_verified',
    'webhook_secret_encrypted',
    'test_mode_validated',
    'aes_encryption_ready',
    isProd ? 'live_mode_confirmed' : 'mode_confirmed',
  ];

  const now = nowIso();
  const nextControl: StoredFlutterwaveControlRecord = {
    ...control,
    readinessChecksPassed: true,
    readinessChecksPassedAt: now,
    readinessChecks: passedChecks,
  };

  await runGatewayControlReadOrWrite(db, async (exec) => {
    await upsertPlatformSetting(exec, GATEWAY_CONTROL_SETTINGS_KEY, nextControl, caller.userId, now);
    await recordAuditLog(exec, {
      businessId: null,
      actorUserId: caller.userId,
      actorName: caller.fullName,
      action: 'flutterwave_readiness_checks_passed',
      entityType: 'platform_settings',
      entityId: GATEWAY_CONTROL_SETTINGS_KEY,
      newValue: {
        provider: 'flutterwave',
        passedChecks,
        status: control.explicitlyEnabled ? 'active' : 'dormant',
      },
    });
  });

  return { ok: true, passedChecks, gatewayControl: await getCentralizedGatewayControlState(db) };
}

/**
 * Step 6-8 (Root Admin only): Explicitly activate Flutterwave after all prerequisite checks pass.
 */
export async function activatePlatformFlutterwaveGateway(
  db: DbClient,
  caller: { isRootAdmin: boolean; userId: string; fullName: string },
  input: { confirmActivation?: boolean; confirmationPhrase?: string }
) {
  await assertRootGatewayAuthorityOrThrow(db, caller, 'activate_flutterwave_gateway');

  if (
    input.confirmActivation !== true ||
    String(input.confirmationPhrase || '').trim().toUpperCase() !== FLUTTERWAVE_ACTIVATION_CONFIRMATION_PHRASE
  ) {
    throw new DomainError(
      `Explicit Root Admin confirmation is required (${FLUTTERWAVE_ACTIVATION_CONFIRMATION_PHRASE}).`,
      400,
      'ACTIVATION_CONFIRMATION_REQUIRED'
    );
  }

  const state = await getCentralizedGatewayControlState(db);
  if (
    !state.flutterwave.credentialsConfigured ||
    !state.flutterwave.credentialsVerified ||
    !state.flutterwave.testModeValidated ||
    !state.flutterwave.readinessChecksPassed
  ) {
    throw new DomainError(
      'Cannot activate Flutterwave until credentials, webhook verification, test-mode validation, and readiness checks all pass.',
      400,
      'ACTIVATION_PREREQUISITES_INCOMPLETE'
    );
  }

  const { control } = await runGatewayControlReadOrWrite(db, loadGatewayControlRecord);
  const now = nowIso();
  const nextControl: StoredFlutterwaveControlRecord = {
    ...control,
    explicitlyEnabled: true,
    activatedByUserId: caller.userId,
    activatedByName: caller.fullName,
    activatedAt: now,
  };

  await runGatewayControlReadOrWrite(db, async (exec) => {
    await upsertPlatformSetting(exec, GATEWAY_CONTROL_SETTINGS_KEY, nextControl, caller.userId, now);
    await recordAuditLog(exec, {
      businessId: null,
      actorUserId: caller.userId,
      actorName: caller.fullName,
      action: 'flutterwave_gateway_activated',
      entityType: 'platform_settings',
      entityId: GATEWAY_CONTROL_SETTINGS_KEY,
      previousValue: { enabled: false, status: 'dormant' },
      newValue: {
        provider: 'flutterwave',
        enabled: true,
        status: 'active',
        mode: state.flutterwave.mode,
        activatedByUserId: caller.userId,
        activatedByName: caller.fullName,
        activatedAt: now,
      },
    });
  });

  return { ok: true, gatewayControl: await getCentralizedGatewayControlState(db) };
}

/**
 * Root Admin kill-switch to return Flutterwave to DORMANT state immediately.
 */
export async function deactivatePlatformFlutterwaveGateway(
  db: DbClient,
  caller: { isRootAdmin: boolean; userId: string; fullName: string },
  reason?: string
) {
  await assertRootGatewayAuthorityOrThrow(db, caller, 'deactivate_flutterwave_gateway');

  const { control } = await runGatewayControlReadOrWrite(db, loadGatewayControlRecord);
  const now = nowIso();
  const nextControl: StoredFlutterwaveControlRecord = {
    ...control,
    explicitlyEnabled: false,
    deactivatedByUserId: caller.userId,
    deactivatedAt: now,
  };

  await runGatewayControlReadOrWrite(db, async (exec) => {
    await upsertPlatformSetting(exec, GATEWAY_CONTROL_SETTINGS_KEY, nextControl, caller.userId, now);
    await recordAuditLog(exec, {
      businessId: null,
      actorUserId: caller.userId,
      actorName: caller.fullName,
      action: 'flutterwave_gateway_deactivated',
      entityType: 'platform_settings',
      entityId: GATEWAY_CONTROL_SETTINGS_KEY,
      newValue: {
        provider: 'flutterwave',
        enabled: false,
        status: 'dormant',
        reason: reason ? String(reason).slice(0, 240) : 'Disabled by Root Admin',
      },
    });
  });

  return { ok: true, gatewayControl: await getCentralizedGatewayControlState(db) };
}
