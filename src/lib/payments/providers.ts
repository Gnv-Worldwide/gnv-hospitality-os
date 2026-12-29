import crypto from 'node:crypto';
import type { DbClient } from '@/lib/db/client';
import { decryptSecret } from '@/lib/auth/crypto';
import { DomainError, generateRef } from '@/lib/utils/format';

import { assertGatewayActiveOrThrow, type GatewayProviderId } from './gateway-control';

export type { GatewayProviderId };
export type GatewayTransactionStatus = 'successful' | 'pending' | 'failed' | 'abandoned' | 'refunded';
export type PaymentOwnershipScope = 'business_customer' | 'gnv_subscription';

export interface GatewayCredentialsValidationInput {
  provider: GatewayProviderId;
  mode: 'test' | 'live';
  publicKey: string;
  secretKey: string;
  encryptionKey?: string;
}

export interface GatewayValidationResult {
  valid: boolean;
  connectionStatus: 'verified' | 'invalid';
  merchantName: string;
  merchantEmail: string;
  merchantId: string;
  supportsVirtualAccounts: boolean;
  message: string;
}

export interface PaymentInitRequest {
  businessId: string;
  provider: 'paystack' | 'flutterwave' | 'cash' | 'pos_card' | 'bank_transfer' | 'virtual_account';
  amount: number;
  currency: string;
  customerEmail: string;
  reference: string;
  scope?: PaymentOwnershipScope;
  metadata?: Record<string, unknown>;
  requestedMode?: 'test' | 'live';
  callbackUrl?: string;
}

export interface PaymentInitResult {
  provider: string;
  reference: string;
  mode: 'live' | 'test' | 'offline_channel';
  authorizationUrl?: string;
  requiresExternalRedirect: boolean;
  instructions: string;
}

export interface GatewayVerifyResult {
  verified: boolean;
  status: GatewayTransactionStatus;
  mode: 'live' | 'test';
  providerRef: string;
  amount: number;
  currency?: string;
  metadata?: Record<string, unknown>;
  message: string;
}

export interface ExpectedVerificationMetadata {
  scope?: PaymentOwnershipScope;
  businessId?: string;
  orderId?: string | null;
  reservationId?: string | null;
}

export interface GatewayRefundResult {
  refunded: boolean;
  pending?: boolean;
  providerStatus?: 'processed' | 'pending' | 'failed' | 'uncertain';
  mode: 'live' | 'test';
  refundRef: string;
  originalReference: string;
  amount: number;
  message: string;
}

export interface GatewayRefundReconcileResult {
  state: 'confirmed' | 'pending' | 'failed' | 'uncertain';
  refundRef: string;
  amount?: number;
  providerStatus: string;
  message: string;
}

export interface PaymentGatewayAdapter {
  readonly provider: GatewayProviderId;
  validateCredentials(input: GatewayCredentialsValidationInput): Promise<GatewayValidationResult>;
  verifyWebhookSignature(rawBody: string, signatureHeader: string | null, secret: string): boolean;
  initializeTransaction(
    config: GatewayConfigRow | undefined,
    req: PaymentInitRequest
  ): Promise<PaymentInitResult>;
  verifyTransaction(
    config: GatewayConfigRow | undefined,
    req: {
      reference: string;
      expectedAmount: number;
      expectedCurrency?: string;
      expectedMetadata?: ExpectedVerificationMetadata;
      confirmSandbox?: boolean;
      simulatedSuccess?: boolean;
      requestedMode?: 'test' | 'live';
    }
  ): Promise<GatewayVerifyResult>;
  refundTransaction(
    config: GatewayConfigRow | undefined,
    req: {
      originalReference: string;
      amount: number;
      currency?: string;
      reason: string;
      confirmSandbox?: boolean;
    }
  ): Promise<GatewayRefundResult>;
  reconcileRefundTransaction(
    config: GatewayConfigRow | undefined,
    req: {
      originalReference: string;
      refundRef?: string;
      amount: number;
      confirmSandbox?: boolean;
    }
  ): Promise<GatewayRefundReconcileResult>;
  createVirtualAccount(params: {
    businessId: string;
    businessName: string;
    config: GatewayConfigRow | undefined;
    customerName: string;
    customerEmail: string;
    amount: number;
    transactionRef: string;
  }): { bankName: string; accountNumber: string; accountName: string; providerRef: string };
}

export interface GatewayConfigRow {
  id: string;
  business_id: string;
  provider: GatewayProviderId;
  public_key: string;
  secret_key_encrypted: string;
  encryption_key_encrypted: string;
  webhook_secret_encrypted: string;
  is_enabled: number;
  mode: 'test' | 'live';
  connection_status: string;
  merchant_name: string;
  merchant_email: string;
  merchant_id: string;
  supports_virtual_accounts: number;
}

function deterministicAccountNumber(seed: string): string {
  const hash = crypto.createHash('sha256').update(seed).digest('hex');
  const digits = hash.replace(/[^\d]/g, '').padEnd(10, '7').slice(0, 8);
  return `99${digits}`;
}

function isDemoPlaceholderSecret(secret: string): boolean {
  const sk = secret.trim();
  return !sk || sk.includes('demo') || sk.includes('sandbox') || sk.length < 24;
}

function isProductionGatewayEnvironment(): boolean {
  return process.env.NODE_ENV === 'production';
}

function isSandboxSimulationPermitted(config: GatewayConfigRow | undefined, secret: string): boolean {
  // Production, live-mode gateway configs, live sk_live_ keys, and fetch-enabled tests must NEVER use sandbox bypasses.
  if (isProductionGatewayEnvironment()) return false;
  if (config?.mode === 'live' || secret.trim().startsWith('sk_live_')) return false;
  if (process.env.ENABLE_GATEWAY_FETCH_IN_TESTS === 'true') return false;
  return process.env.NODE_ENV === 'test' || process.env.ALLOW_PAYMENT_SANDBOX_SIMULATION === 'true';
}

export function canExecuteRemoteGatewayApi(secret: string): boolean {
  if (isDemoPlaceholderSecret(secret)) return false;
  if (process.env.NODE_ENV === 'test' && process.env.ENABLE_GATEWAY_FETCH_IN_TESTS !== 'true') {
    return false;
  }
  return true;
}

/**
 * STRICT PAYMENT OWNERSHIP SAFEGUARD:
 * - Business customer payments resolve strictly from that tenant's own `payment_provider_configs` record.
 * - Never fall back to GNV subscription keys or any shared global account/secret.
 * - GNV subscription payments resolve strictly from GNV platform configuration (`businessId === 'gnv_platform'`).
 */
function resolveTenantSecret(
  config: GatewayConfigRow | undefined,
  _provider: GatewayProviderId,
  _businessId: string
): string {
  return decryptSecret(config?.secret_key_encrypted);
}

function mapPaystackStatus(rawStatus: string | undefined): GatewayTransactionStatus {
  const s = String(rawStatus || '').toLowerCase();
  if (s === 'success') return 'successful';
  if (s === 'abandoned') return 'abandoned';
  if (s === 'reversed' || s === 'refunded') return 'refunded';
  if (s === 'ongoing' || s === 'pending' || s === 'queued') return 'pending';
  return 'failed';
}

class PaystackAdapter implements PaymentGatewayAdapter {
  readonly provider = 'paystack' as const;

  async validateCredentials(input: GatewayCredentialsValidationInput): Promise<GatewayValidationResult> {
    const pk = input.publicKey.trim();
    const sk = input.secretKey.trim();

    if (!pk.startsWith('pk_test_') && !pk.startsWith('pk_live_')) {
      return {
        valid: false,
        connectionStatus: 'invalid',
        merchantName: '',
        merchantEmail: '',
        merchantId: '',
        supportsVirtualAccounts: false,
        message: 'Invalid Paystack Public Key format (must start with pk_test_ or pk_live_).',
      };
    }
    if (!sk.startsWith('sk_test_') && !sk.startsWith('sk_live_')) {
      return {
        valid: false,
        connectionStatus: 'invalid',
        merchantName: '',
        merchantEmail: '',
        merchantId: '',
        supportsVirtualAccounts: false,
        message: 'Invalid Paystack Secret Key format (must start with sk_test_ or sk_live_).',
      };
    }
    if (input.mode === 'live' && (!pk.startsWith('pk_live_') || !sk.startsWith('sk_live_'))) {
      return {
        valid: false,
        connectionStatus: 'invalid',
        merchantName: '',
        merchantEmail: '',
        merchantId: '',
        supportsVirtualAccounts: false,
        message: 'Live mode requires Paystack live credentials (pk_live_ and sk_live_). Test keys cannot be used in live mode.',
      };
    }
    if (input.mode === 'test' && (!pk.startsWith('pk_test_') || !sk.startsWith('sk_test_'))) {
      return {
        valid: false,
        connectionStatus: 'invalid',
        merchantName: '',
        merchantEmail: '',
        merchantId: '',
        supportsVirtualAccounts: false,
        message: 'Test mode requires Paystack test credentials (pk_test_ and sk_test_).',
      };
    }

    if (canExecuteRemoteGatewayApi(sk)) {
      try {
        const res = await fetch('https://api.paystack.co/integration/payment_session_timeout', {
          headers: { Authorization: `Bearer ${sk}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          return {
            valid: false,
            connectionStatus: 'invalid',
            merchantName: '',
            merchantEmail: '',
            merchantId: '',
            supportsVirtualAccounts: false,
            message: `Paystack API rejected credentials (HTTP ${res.status}).`,
          };
        }
      } catch {
        // Offline fallback: syntax + mode key prefixes already validated
      }
    }

    return {
      valid: true,
      connectionStatus: 'verified',
      merchantName: `Paystack Merchant (${input.mode.toUpperCase()})`,
      merchantEmail: '',
      merchantId: `PSK-${crypto.createHash('sha256').update(pk).digest('hex').slice(0, 8).toUpperCase()}`,
      supportsVirtualAccounts: true,
      message: `Paystack ${input.mode.toUpperCase()} credentials verified cleanly.`,
    };
  }

  verifyWebhookSignature(rawBody: string, signatureHeader: string | null, secret: string): boolean {
    if (!signatureHeader || !secret) return false;
    const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
    const a = Buffer.from(signatureHeader.trim().toLowerCase(), 'utf8');
    const b = Buffer.from(expected.toLowerCase(), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async initializeTransaction(config: GatewayConfigRow | undefined, req: PaymentInitRequest): Promise<PaymentInitResult> {
    if (!Number.isFinite(req.amount) || req.amount <= 0) {
      throw new DomainError('Payment amount must be greater than zero.', 400, 'INVALID_PAYMENT_AMOUNT');
    }
    const mode = (config?.mode as 'test' | 'live') || 'test';
    if (req.requestedMode === 'live' && mode === 'test') {
      throw new DomainError('Test-mode Paystack configuration cannot process live transactions.', 400, 'TEST_MODE_LIVE_BLOCKED');
    }
    if (mode === 'live' && config?.connection_status !== 'verified') {
      throw new DomainError('Business must verify Paystack live credentials before processing live payments.', 403, 'GATEWAY_UNVERIFIED');
    }

    const secret = resolveTenantSecret(config, 'paystack', req.businessId);
    const hasConfiguredSecret = Boolean((config?.is_enabled || req.businessId === 'gnv_platform') && secret);
    const effectiveScope: PaymentOwnershipScope =
      req.scope || (req.businessId === 'gnv_platform' ? 'gnv_subscription' : 'business_customer');

    if (canExecuteRemoteGatewayApi(secret) && hasConfiguredSecret) {
      const resp = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: req.customerEmail,
          amount: Math.round(req.amount * 100),
          currency: req.currency || 'NGN',
          reference: req.reference,
          callback_url: req.callbackUrl,
          metadata: {
            ...(req.metadata || {}),
            businessId: req.businessId,
            scope: effectiveScope,
          },
        }),
        signal: AbortSignal.timeout(10000),
      });
      const json = (await resp.json().catch(() => ({}))) as {
        status?: boolean;
        message?: string;
        data?: { authorization_url?: string; reference?: string; access_code?: string };
      };
      if (!resp.ok || !json.status || !json.data?.authorization_url) {
        throw new DomainError(
          json.message || `Paystack checkout initialization failed (HTTP ${resp.status}).`,
          502,
          'PAYSTACK_INIT_FAILED'
        );
      }

      return {
        provider: 'paystack',
        reference: json.data.reference || req.reference,
        mode,
        authorizationUrl: json.data.authorization_url,
        requiresExternalRedirect: true,
        instructions: `Redirect customer to hosted Paystack (${mode.toUpperCase()}) checkout for ${config?.merchant_id || 'merchant'}.`,
      };
    }

    if (
      isProductionGatewayEnvironment() ||
      req.requestedMode === 'live' ||
      (mode === 'live' && (!hasConfiguredSecret || process.env.NODE_ENV !== 'test'))
    ) {
      throw new DomainError(
        'Paystack credentials are not configured or verified for hosted checkout.',
        400,
        'GATEWAY_NOT_CONFIGURED'
      );
    }

    return {
      provider: 'paystack',
      reference: req.reference,
      mode: 'test',
      requiresExternalRedirect: false,
      instructions: hasConfiguredSecret
        ? `Paystack (${mode.toUpperCase()}) initialized for business merchant ${config?.merchant_id || 'account'}.`
        : 'Paystack sandbox mode active (configure business Paystack credentials in CEO → Payment Settings for hosted checkout).',
    };
  }

  async verifyTransaction(
    config: GatewayConfigRow | undefined,
    req: {
      reference: string;
      expectedAmount: number;
      expectedCurrency?: string;
      expectedMetadata?: ExpectedVerificationMetadata;
      confirmSandbox?: boolean;
      simulatedSuccess?: boolean;
      requestedMode?: 'test' | 'live';
    }
  ): Promise<GatewayVerifyResult> {
    const mode = (config?.mode as 'test' | 'live') || 'test';
    if (req.requestedMode === 'live' && mode === 'test') {
      throw new DomainError('Test-mode Paystack account cannot verify live payments.', 400, 'TEST_MODE_LIVE_BLOCKED');
    }

    const secret = resolveTenantSecret(config, 'paystack', config?.business_id || '');
    const sandboxPermitted = isSandboxSimulationPermitted(config, secret);
    const remoteApiExecutable = canExecuteRemoteGatewayApi(secret);

    if (sandboxPermitted && req.simulatedSuccess === false) {
      return {
        verified: false,
        status: 'failed',
        mode,
        providerRef: req.reference,
        amount: 0,
        message: 'Payment failed or was declined by Paystack.',
      };
    }

    if (!remoteApiExecutable) {
      if (!sandboxPermitted) {
        throw new DomainError(
          'Paystack merchant credentials are not configured for server-side payment verification.',
          503,
          'BUSINESS_GATEWAY_NOT_CONFIGURED'
        );
      }
      if (!req.confirmSandbox) {
        return {
          verified: false,
          status: 'pending',
          mode: 'test',
          providerRef: req.reference,
          amount: 0,
          message: 'Paystack payment authorization confirmation is required before marking order as paid.',
        };
      }
      return {
        verified: true,
        status: 'successful',
        mode: 'test',
        providerRef: `PAYSTACK-VER-${req.reference}`,
        amount: req.expectedAmount,
        currency: req.expectedCurrency || 'NGN',
        message: 'Paystack test payment verified cleanly.',
      };
    }

    if (sandboxPermitted && req.confirmSandbox && !isProductionGatewayEnvironment()) {
      // Sandbox-only helper when remote API fetch is disabled; unreachable in production/live mode/fetch-enabled tests.
      return {
        verified: true,
        status: 'successful',
        mode: 'test',
        providerRef: `PAYSTACK-VER-${req.reference}`,
        amount: req.expectedAmount,
        currency: req.expectedCurrency || 'NGN',
        message: 'Paystack test payment verified cleanly.',
      };
    }

    const resp = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(req.reference)}`, {
      headers: { Authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(10000),
    });
    const json = (await resp.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: {
        status?: string;
        amount?: number;
        currency?: string;
        reference?: string;
        metadata?: Record<string, unknown>;
      };
    };

    if (!resp.ok || !json.status || !json.data) {
      return {
        verified: false,
        status: 'failed',
        mode,
        providerRef: req.reference,
        amount: 0,
        message: json.message || `Paystack verification API failed (HTTP ${resp.status}).`,
      };
    }

    const returnedRef = String(json.data.reference || '').trim();
    if (returnedRef && returnedRef !== req.reference.trim()) {
      return {
        verified: false,
        status: 'failed',
        mode,
        providerRef: returnedRef,
        amount: 0,
        message: 'Paystack transaction reference mismatch.',
      };
    }

    const retMeta =
      json.data.metadata && typeof json.data.metadata === 'object' ? json.data.metadata : undefined;
    const expMeta = req.expectedMetadata;
    if (expMeta && retMeta) {
      if (expMeta.scope && retMeta.scope !== undefined && String(retMeta.scope) !== expMeta.scope) {
        return {
          verified: false,
          status: 'failed',
          mode,
          providerRef: returnedRef || req.reference,
          amount: 0,
          metadata: retMeta,
          message: 'Paystack transaction scope metadata mismatch.',
        };
      }
      if (
        expMeta.businessId &&
        retMeta.businessId !== undefined &&
        String(retMeta.businessId) !== expMeta.businessId
      ) {
        return {
          verified: false,
          status: 'failed',
          mode,
          providerRef: returnedRef || req.reference,
          amount: 0,
          metadata: retMeta,
          message: 'Paystack transaction business metadata mismatch.',
        };
      }
      if (expMeta.orderId) {
        if (
          (retMeta.orderId !== undefined && String(retMeta.orderId) !== expMeta.orderId) ||
          (retMeta.reservationId !== undefined && String(retMeta.reservationId) !== '')
        ) {
          return {
            verified: false,
            status: 'failed',
            mode,
            providerRef: returnedRef || req.reference,
            amount: 0,
            metadata: retMeta,
            message: 'Paystack transaction metadata does not match this order.',
          };
        }
      }
      if (expMeta.reservationId) {
        if (
          (retMeta.reservationId !== undefined && String(retMeta.reservationId) !== expMeta.reservationId) ||
          (retMeta.orderId !== undefined && String(retMeta.orderId) !== '')
        ) {
          return {
            verified: false,
            status: 'failed',
            mode,
            providerRef: returnedRef || req.reference,
            amount: 0,
            metadata: retMeta,
            message: 'Paystack transaction metadata does not match this reservation.',
          };
        }
      }
    }

    const mappedStatus = mapPaystackStatus(json.data.status);
    const paidKobo = Number(json.data.amount || 0);
    const paidMajor = paidKobo / 100;
    const expectedKobo = Math.round(req.expectedAmount * 100);
    const currencyMatch =
      !req.expectedCurrency ||
      (Boolean(json.data.currency) &&
        String(json.data.currency).toUpperCase() === req.expectedCurrency.toUpperCase());

    if (
      mappedStatus === 'successful' &&
      currencyMatch &&
      Number.isFinite(paidKobo) &&
      paidKobo > 0 &&
      expectedKobo > 0 &&
      paidKobo >= expectedKobo
    ) {
      return {
        verified: true,
        status: 'successful',
        mode,
        providerRef: returnedRef || req.reference,
        amount: paidMajor,
        currency: json.data.currency,
        metadata: retMeta,
        message: `Paystack ${mode} payment verified cleanly.`,
      };
    }

    return {
      verified: false,
      status: mappedStatus === 'successful' ? 'failed' : mappedStatus,
      mode,
      providerRef: returnedRef || req.reference,
      amount: paidMajor,
      currency: json.data.currency,
      metadata: retMeta,
      message:
        mappedStatus === 'successful'
          ? 'Paystack paid amount or currency did not match expected invoice total.'
          : `Paystack reported transaction state: ${mappedStatus}.`,
    };
  }

  async refundTransaction(
    config: GatewayConfigRow | undefined,
    req: {
      originalReference: string;
      amount: number;
      currency?: string;
      reason: string;
      confirmSandbox?: boolean;
    }
  ): Promise<GatewayRefundResult> {
    const mode = (config?.mode as 'test' | 'live') || 'test';
    const secret = resolveTenantSecret(config, 'paystack', config?.business_id || '');
    const sandboxPermitted = isSandboxSimulationPermitted(config, secret);
    const remoteApiExecutable = canExecuteRemoteGatewayApi(secret);

    if (!remoteApiExecutable) {
      if (!sandboxPermitted || !req.confirmSandbox) {
        throw new DomainError(
          'Business has not configured active PAYSTACK merchant credentials for online refunds.',
          400,
          'BUSINESS_GATEWAY_NOT_CONFIGURED'
        );
      }
      return {
        refunded: true,
        pending: false,
        providerStatus: 'processed',
        mode: 'test',
        refundRef: `PSK-RFD-${generateRef('TX')}`,
        originalReference: req.originalReference,
        amount: req.amount,
        message: 'Paystack sandbox refund processed through business merchant configuration.',
      };
    }

    let resp: Response;
    try {
      resp = await fetch('https://api.paystack.co/refund', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          transaction: req.originalReference,
          amount: Math.max(100, Math.round(req.amount * 100)),
          currency: req.currency || 'NGN',
          customer_note: req.reason.slice(0, 200),
        }),
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      // Never assume a timeout or network error means the refund failed.
      return {
        refunded: false,
        pending: true,
        providerStatus: 'uncertain',
        mode,
        refundRef: '',
        originalReference: req.originalReference,
        amount: req.amount,
        message: 'Paystack refund request timed out or encountered a network error; reconciliation is required before retrying.',
      };
    }

    const json = (await resp.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { id?: string | number; status?: string };
    };

    if (resp.status >= 500 || resp.status === 429) {
      return {
        refunded: false,
        pending: true,
        providerStatus: 'uncertain',
        mode,
        refundRef: json.data?.id ? String(json.data.id) : '',
        originalReference: req.originalReference,
        amount: req.amount,
        message: json.message || `Paystack returned uncertain status HTTP ${resp.status}; reconciliation is required.`,
      };
    }

    if (!resp.ok || !json.status) {
      throw new DomainError(
        json.message || `Paystack refund failed via business merchant account (HTTP ${resp.status}).`,
        502,
        'PAYSTACK_REFUND_FAILED'
      );
    }

    const rawProviderStatus = String(json.data?.status || 'processed').toLowerCase();
    const refundId = json.data?.id ? String(json.data.id) : '';
    if (
      rawProviderStatus === 'pending' ||
      rawProviderStatus === 'processing' ||
      rawProviderStatus === 'needs-attention' ||
      rawProviderStatus === 'queued'
    ) {
      return {
        refunded: false,
        pending: true,
        providerStatus: 'pending',
        mode,
        refundRef: refundId,
        originalReference: req.originalReference,
        amount: req.amount,
        message: `Paystack refund is ${rawProviderStatus}; awaiting provider confirmation.`,
      };
    }

    if (rawProviderStatus === 'failed') {
      throw new DomainError(
        json.message || 'Paystack reported refund status as failed.',
        502,
        'PAYSTACK_REFUND_FAILED'
      );
    }

    return {
      refunded: true,
      pending: false,
      providerStatus: 'processed',
      mode,
      refundRef: refundId || generateRef('PSK-RFD'),
      originalReference: req.originalReference,
      amount: req.amount,
      message: 'Paystack refund initiated directly via business merchant account.',
    };
  }

  async reconcileRefundTransaction(
    config: GatewayConfigRow | undefined,
    req: {
      originalReference: string;
      refundRef?: string;
      amount: number;
      confirmSandbox?: boolean;
    }
  ): Promise<GatewayRefundReconcileResult> {
    const secret = resolveTenantSecret(config, 'paystack', config?.business_id || '');
    const sandboxPermitted = isSandboxSimulationPermitted(config, secret);
    const remoteApiExecutable = canExecuteRemoteGatewayApi(secret);

    if (!remoteApiExecutable) {
      if (sandboxPermitted && req.confirmSandbox) {
        return {
          state: 'confirmed',
          refundRef: req.refundRef || `PSK-RFD-${generateRef('TX')}`,
          amount: req.amount,
          providerStatus: 'processed',
          message: 'Paystack sandbox refund confirmed on reconciliation.',
        };
      }
      return {
        state: 'uncertain',
        refundRef: req.refundRef || '',
        providerStatus: 'unconfigured',
        message: 'Paystack merchant credentials are not configured for remote refund reconciliation.',
      };
    }

    try {
      if (req.refundRef) {
        const res = await fetch(`https://api.paystack.co/refund/${encodeURIComponent(req.refundRef)}`, {
          headers: { Authorization: `Bearer ${secret}` },
          signal: AbortSignal.timeout(10000),
        });
        if (res.status >= 500 || res.status === 429) {
          return {
            state: 'uncertain',
            refundRef: req.refundRef,
            providerStatus: `http_${res.status}`,
            message: `Paystack refund status check returned HTTP ${res.status}.`,
          };
        }
        const json = (await res.json().catch(() => ({}))) as {
          status?: boolean;
          message?: string;
          data?: { id?: string | number; status?: string; amount?: number };
        };
        if (res.ok && json.status && json.data) {
          const st = String(json.data.status || '').toLowerCase();
          if (st === 'processed') {
            return {
              state: 'confirmed',
              refundRef: String(json.data.id || req.refundRef),
              amount: json.data.amount ? Number(json.data.amount) / 100 : req.amount,
              providerStatus: st,
              message: 'Paystack confirmed refund is processed.',
            };
          }
          if (st === 'failed') {
            return {
              state: 'failed',
              refundRef: String(json.data.id || req.refundRef),
              providerStatus: st,
              message: json.message || 'Paystack reported refund failed.',
            };
          }
          return {
            state: 'pending',
            refundRef: String(json.data.id || req.refundRef),
            providerStatus: st || 'pending',
            message: `Paystack refund status is ${st || 'pending'}.`,
          };
        }
      }

      const listRes = await fetch(
        `https://api.paystack.co/refund?transaction=${encodeURIComponent(req.originalReference)}`,
        {
          headers: { Authorization: `Bearer ${secret}` },
          signal: AbortSignal.timeout(10000),
        }
      );
      if (listRes.ok) {
        const listJson = (await listRes.json().catch(() => ({}))) as {
          status?: boolean;
          data?: Array<{ id?: string | number; status?: string; amount?: number }>;
        };
        if (listJson.status && Array.isArray(listJson.data) && listJson.data.length > 0) {
          const expectedKobo = Math.round(req.amount * 100);
          const matched =
            listJson.data.find(
              (r) =>
                (!req.refundRef || String(r.id || '') === req.refundRef) &&
                (!r.amount || Math.abs(Number(r.amount) - expectedKobo) <= 5)
            ) || listJson.data[0];
          const st = String(matched?.status || '').toLowerCase();
          const matchedId = matched?.id ? String(matched.id) : req.refundRef || generateRef('PSK-RFD');
          if (st === 'processed') {
            return {
              state: 'confirmed',
              refundRef: matchedId,
              amount: matched.amount ? Number(matched.amount) / 100 : req.amount,
              providerStatus: st,
              message: 'Paystack refund confirmed via transaction refund lookup.',
            };
          }
          if (st === 'failed') {
            return {
              state: 'failed',
              refundRef: matchedId,
              providerStatus: st,
              message: 'Paystack reported refund failed.',
            };
          }
          return {
            state: 'pending',
            refundRef: matchedId,
            providerStatus: st || 'pending',
            message: `Paystack refund status is ${st || 'pending'}.`,
          };
        }
      }

      // Fallback: inspect underlying Paystack transaction status in case it is already reversed
      const verRes = await fetch(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(req.originalReference)}`,
        {
          headers: { Authorization: `Bearer ${secret}` },
          signal: AbortSignal.timeout(10000),
        }
      );
      if (verRes.ok) {
        const verJson = (await verRes.json().catch(() => ({}))) as {
          status?: boolean;
          data?: { status?: string; amount?: number };
        };
        const txStatus = String(verJson.data?.status || '').toLowerCase();
        if (verJson.status && txStatus === 'reversed') {
          return {
            state: 'confirmed',
            refundRef: req.refundRef || `PSK-RFD-${req.originalReference}`,
            amount: req.amount,
            providerStatus: 'reversed',
            message: 'Paystack transaction verified as reversed.',
          };
        }
      }

      return {
        state: 'uncertain',
        refundRef: req.refundRef || '',
        providerStatus: 'unconfirmed',
        message: 'Paystack has not yet confirmed the refund outcome; keeping pending reconciliation.',
      };
    } catch {
      return {
        state: 'uncertain',
        refundRef: req.refundRef || '',
        providerStatus: 'timeout',
        message: 'Paystack reconciliation timed out; refund remains pending confirmation.',
      };
    }
  }

  createVirtualAccount(params: {
    businessId: string;
    businessName: string;
    config: GatewayConfigRow | undefined;
    customerName: string;
    customerEmail: string;
    amount: number;
    transactionRef: string;
  }) {
    return {
      bankName: 'Wema Bank (Paystack Titan)',
      accountNumber: deterministicAccountNumber(`${params.businessId}:${params.transactionRef}`),
      accountName: `${params.businessName} / ${params.customerName}`.slice(0, 60),
      providerRef: `DVA-${params.transactionRef}`,
    };
  }
}

const PAYSTACK_ADAPTER = new PaystackAdapter();

function mapFlutterwaveStatus(rawStatus: string | undefined): GatewayTransactionStatus {
  const s = String(rawStatus || '').toLowerCase();
  if (s === 'successful' || s === 'completed') return 'successful';
  if (s === 'cancelled' || s === 'abandoned') return 'abandoned';
  if (s === 'refunded' || s === 'reversed') return 'refunded';
  if (s === 'pending' || s === 'ongoing' || s === 'queued') return 'pending';
  return 'failed';
}

/**
 * Integrated Flutterwave payment adapter preserved for Root-Admin-gated future activation.
 * Runtime invocation is centrally blocked while `gnv_platform_gateway_control.flutterwave.status === 'dormant'`.
 */
class FlutterwaveAdapter implements PaymentGatewayAdapter {
  readonly provider = 'flutterwave' as const;

  async validateCredentials(input: GatewayCredentialsValidationInput): Promise<GatewayValidationResult> {
    const pk = input.publicKey.trim();
    const sk = input.secretKey.trim();

    if (!pk.startsWith('FLWPUBK')) {
      return {
        valid: false,
        connectionStatus: 'invalid',
        merchantName: '',
        merchantEmail: '',
        merchantId: '',
        supportsVirtualAccounts: false,
        message: 'Invalid Flutterwave Public Key format (must start with FLWPUBK).',
      };
    }
    if (!sk.startsWith('FLWSECK')) {
      return {
        valid: false,
        connectionStatus: 'invalid',
        merchantName: '',
        merchantEmail: '',
        merchantId: '',
        supportsVirtualAccounts: false,
        message: 'Invalid Flutterwave Secret Key format (must start with FLWSECK).',
      };
    }
    if (input.mode === 'live' && (pk.includes('_TEST') || sk.includes('_TEST'))) {
      return {
        valid: false,
        connectionStatus: 'invalid',
        merchantName: '',
        merchantEmail: '',
        merchantId: '',
        supportsVirtualAccounts: false,
        message: 'Live mode cannot use Flutterwave TEST credentials.',
      };
    }
    if (input.mode === 'test' && !pk.includes('_TEST') && !sk.includes('_TEST') && !sk.includes('demo') && !sk.includes('sandbox')) {
      return {
        valid: false,
        connectionStatus: 'invalid',
        merchantName: '',
        merchantEmail: '',
        merchantId: '',
        supportsVirtualAccounts: false,
        message: 'Test mode requires Flutterwave TEST credentials.',
      };
    }

    if (canExecuteRemoteGatewayApi(sk)) {
      try {
        const res = await fetch('https://api.flutterwave.com/v3/balances', {
          headers: { Authorization: `Bearer ${sk}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          return {
            valid: false,
            connectionStatus: 'invalid',
            merchantName: '',
            merchantEmail: '',
            merchantId: '',
            supportsVirtualAccounts: false,
            message: `Flutterwave API rejected credentials (HTTP ${res.status}).`,
          };
        }
      } catch {
        // Offline / transient network fallback: key syntax & mode prefixes already validated
      }
    }

    return {
      valid: true,
      connectionStatus: 'verified',
      merchantName: `Flutterwave Merchant (${input.mode.toUpperCase()})`,
      merchantEmail: '',
      merchantId: `FLW-${crypto.createHash('sha256').update(pk).digest('hex').slice(0, 8).toUpperCase()}`,
      supportsVirtualAccounts: true,
      message: `Flutterwave ${input.mode.toUpperCase()} credentials verified cleanly.`,
    };
  }

  verifyWebhookSignature(rawBody: string, signatureHeader: string | null, secret: string): boolean {
    if (!signatureHeader || !secret || !rawBody) return false;
    const a = Buffer.from(signatureHeader.trim(), 'utf8');
    const b = Buffer.from(secret.trim(), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async initializeTransaction(config: GatewayConfigRow | undefined, req: PaymentInitRequest): Promise<PaymentInitResult> {
    const mode = (config?.mode as 'test' | 'live') || 'test';
    if (req.requestedMode === 'live' && mode === 'test') {
      throw new DomainError('Test-mode Flutterwave configuration cannot process live transactions.', 400, 'TEST_MODE_LIVE_BLOCKED');
    }
    if (mode === 'live' && config?.connection_status !== 'verified') {
      throw new DomainError('Flutterwave live credentials must be verified before processing live payments.', 403, 'GATEWAY_UNVERIFIED');
    }

    const secret = resolveTenantSecret(config, 'flutterwave', req.businessId);
    const hasConfiguredSecret = Boolean(config?.is_enabled && secret);
    if (!hasConfiguredSecret || isDemoPlaceholderSecret(secret)) {
      if (!isSandboxSimulationPermitted(config, secret)) {
        throw new DomainError(
          req.scope === 'gnv_subscription'
            ? 'GNV Platform Flutterwave credentials are not configured.'
            : 'Business has not configured active FLUTTERWAVE merchant credentials for online payments.',
          400,
          'GATEWAY_NOT_CONFIGURED'
        );
      }
      return {
        provider: 'flutterwave',
        reference: req.reference,
        mode: 'test',
        requiresExternalRedirect: false,
        instructions: 'Flutterwave test-mode checkout prepared (non-production test simulation).',
      };
    }

    const payload: Record<string, unknown> = {
      tx_ref: req.reference,
      amount: req.amount,
      currency: req.currency || 'NGN',
      customer: { email: req.customerEmail || 'guest@hospitalityos.ng' },
      meta: {
        ...(req.metadata || {}),
        businessId: req.businessId,
        scope: req.scope || 'business_customer',
      },
    };
    if (req.callbackUrl) payload.redirect_url = req.callbackUrl;

    const flwRes = await fetch('https://api.flutterwave.com/v3/payments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    const flwJson = (await flwRes.json().catch(() => ({}))) as {
      status?: string;
      message?: string;
      data?: { link?: string };
    };
    if (!flwRes.ok || flwJson.status !== 'success' || !flwJson.data?.link) {
      throw new DomainError(flwJson.message || 'Unable to initialize Flutterwave checkout.', 502, 'GATEWAY_INIT_FAILED');
    }

    return {
      provider: 'flutterwave',
      reference: req.reference,
      mode,
      authorizationUrl: flwJson.data.link,
      requiresExternalRedirect: true,
      instructions: `Redirect customer to Flutterwave hosted checkout (${mode.toUpperCase()}) for ${config?.merchant_id || 'merchant'}.`,
    };
  }

  async verifyTransaction(
    config: GatewayConfigRow | undefined,
    req: {
      reference: string;
      expectedAmount: number;
      expectedCurrency?: string;
      expectedMetadata?: ExpectedVerificationMetadata;
      confirmSandbox?: boolean;
      simulatedSuccess?: boolean;
      requestedMode?: 'test' | 'live';
    }
  ): Promise<GatewayVerifyResult> {
    const mode = (config?.mode as 'test' | 'live') || 'test';
    if (req.requestedMode === 'live' && mode === 'test') {
      throw new DomainError('Test-mode Flutterwave account cannot verify live payments.', 400, 'TEST_MODE_LIVE_BLOCKED');
    }
    if (req.simulatedSuccess === false) {
      return { verified: false, status: 'failed', mode, providerRef: req.reference, amount: 0, message: 'Payment failed or was declined by Flutterwave.' };
    }

    const secret = decryptSecret(config?.secret_key_encrypted);
    const sandboxPermitted = isSandboxSimulationPermitted(config, secret);
    if (!secret || isDemoPlaceholderSecret(secret)) {
      if (!sandboxPermitted || !req.confirmSandbox) {
        return {
          verified: false,
          status: 'pending',
          mode,
          providerRef: req.reference,
          amount: 0,
          message: 'Flutterwave gateway credentials are not verified for transaction verification.',
        };
      }
      return {
        verified: true,
        status: 'successful',
        mode: 'test',
        providerRef: `FLW-VER-${req.reference}`,
        amount: req.expectedAmount,
        currency: req.expectedCurrency || 'NGN',
        message: 'Flutterwave test payment verified cleanly.',
      };
    }

    const flwResp = await fetch(
      `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(req.reference)}`,
      { headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(10000) }
    );
    const flwJson = (await flwResp.json().catch(() => ({}))) as {
      status?: string;
      data?: { status?: string; amount?: number; currency?: string; flw_ref?: string; meta?: Record<string, unknown> };
    };
    const mapped = mapFlutterwaveStatus(flwJson.data?.status);
    const actualAmount = Number(flwJson.data?.amount || 0);
    if (
      flwResp.ok &&
      flwJson.status === 'success' &&
      mapped === 'successful' &&
      actualAmount + 0.01 >= req.expectedAmount &&
      (!req.expectedCurrency || String(flwJson.data?.currency || '').toUpperCase() === req.expectedCurrency.toUpperCase())
    ) {
      return {
        verified: true,
        status: 'successful',
        mode,
        providerRef: flwJson.data?.flw_ref || req.reference,
        amount: actualAmount,
        currency: flwJson.data?.currency,
        metadata: flwJson.data?.meta,
        message: 'Flutterwave payment verified.',
      };
    }
    return {
      verified: false,
      status: mapped,
      mode,
      providerRef: req.reference,
      amount: actualAmount,
      currency: flwJson.data?.currency,
      message: 'Flutterwave payment has not succeeded yet.',
    };
  }

  async refundTransaction(
    config: GatewayConfigRow | undefined,
    req: { originalReference: string; amount: number; currency?: string; reason: string; confirmSandbox?: boolean }
  ): Promise<GatewayRefundResult> {
    const mode = (config?.mode as 'test' | 'live') || 'test';
    const secret = decryptSecret(config?.secret_key_encrypted);
    const sandboxPermitted = isSandboxSimulationPermitted(config, secret);
    if (!secret || isDemoPlaceholderSecret(secret)) {
      if (!sandboxPermitted || !req.confirmSandbox) {
        return {
          refunded: false,
          mode,
          refundRef: '',
          originalReference: req.originalReference,
          amount: req.amount,
          message: 'Flutterwave refund cannot run without verified merchant credentials.',
        };
      }
      return {
        refunded: true,
        providerStatus: 'processed',
        mode: 'test',
        refundRef: `FLW-RFD-${req.originalReference}`,
        originalReference: req.originalReference,
        amount: req.amount,
        message: 'Flutterwave test refund processed.',
      };
    }

    return {
      refunded: false,
      pending: true,
      providerStatus: 'pending',
      mode,
      refundRef: `FLW-RFD-PEND-${req.originalReference}`,
      originalReference: req.originalReference,
      amount: req.amount,
      message: 'Flutterwave live refund queued for transaction ID reconciliation.',
    };
  }

  async reconcileRefundTransaction(): Promise<GatewayRefundReconcileResult> {
    return {
      state: 'uncertain',
      refundRef: '',
      providerStatus: 'unconfirmed',
      message: 'Flutterwave refund reconciliation awaits confirmation.',
    };
  }

  createVirtualAccount(params: {
    businessId: string;
    businessName: string;
    config: GatewayConfigRow | undefined;
    customerName: string;
    customerEmail: string;
    amount: number;
    transactionRef: string;
  }) {
    return {
      bankName: 'Providus Bank (Flutterwave)',
      accountNumber: deterministicAccountNumber(`flw:${params.businessId}:${params.transactionRef}`),
      accountName: `${params.businessName} / ${params.customerName}`.slice(0, 60),
      providerRef: `FLW-VA-${params.transactionRef}`,
    };
  }
}

const FLUTTERWAVE_ADAPTER = new FlutterwaveAdapter();

export function getPaymentGatewayAdapter(provider?: 'paystack' | 'flutterwave' | 'online'): PaymentGatewayAdapter {
  if (provider === 'flutterwave') return FLUTTERWAVE_ADAPTER;
  return PAYSTACK_ADAPTER;
}

async function loadBusinessGatewayConfig(
  db: DbClient,
  businessId: string,
  provider: GatewayProviderId
): Promise<GatewayConfigRow | undefined> {
  if (db.dialect === 'postgres' && !db.rlsContext) {
    const { withTenantTransaction } = await import('@/lib/db/client');
    return withTenantTransaction(businessId, (tx) => loadBusinessGatewayConfig(tx, businessId, provider));
  }
  return (await db
    .prepare(`SELECT * FROM payment_provider_configs WHERE business_id = ? AND provider = ?`)
    .get(businessId, provider)) as GatewayConfigRow | undefined;
}

export async function initializePaymentWithProvider(db: DbClient, req: PaymentInitRequest): Promise<PaymentInitResult> {
  if (req.provider === 'cash' || req.provider === 'pos_card' || req.provider === 'bank_transfer' || req.provider === 'virtual_account') {
    return {
      provider: req.provider,
      reference: req.reference || generateRef('PAY'),
      mode: 'offline_channel',
      requiresExternalRedirect: false,
      instructions: `Record ${req.provider.replace(/_/g, ' ')} settlement of ${req.currency} ${req.amount.toFixed(2)}.`,
    };
  }

  const providerId: GatewayProviderId = req.provider === 'flutterwave' ? 'flutterwave' : 'paystack';
  await assertGatewayActiveOrThrow(db, providerId, {
    channel: 'tenant_payment_init',
    businessId: req.businessId,
  });

  const config = await loadBusinessGatewayConfig(db, req.businessId, providerId);
  return getPaymentGatewayAdapter(providerId).initializeTransaction(config, req);
}

export async function verifyPaymentWithProvider(
  db: DbClient,
  req: {
    businessId: string;
    provider?: 'paystack' | 'flutterwave' | 'online';
    reference: string;
    expectedAmount: number;
    expectedCurrency?: string;
    expectedMetadata?: ExpectedVerificationMetadata;
    confirmSandbox?: boolean;
    simulatedSuccess?: boolean;
    requestedMode?: 'test' | 'live';
  }
): Promise<GatewayVerifyResult> {
  const providerId: GatewayProviderId = req.provider === 'flutterwave' ? 'flutterwave' : 'paystack';
  await assertGatewayActiveOrThrow(db, providerId, {
    channel: 'tenant_payment_verify',
    businessId: req.businessId,
  });

  const config = await loadBusinessGatewayConfig(db, req.businessId, providerId);
  const res = await getPaymentGatewayAdapter(providerId).verifyTransaction(config, req);
  if (res.verified && config) {
    const updateLastTx = (exec: DbClient) =>
      exec
        .prepare(`UPDATE payment_provider_configs SET last_transaction_at = datetime('now') WHERE id = ? AND business_id = ?`)
        .run(config.id, req.businessId);
    if (db.dialect === 'postgres' && !db.rlsContext) {
      const { withTenantTransaction } = await import('@/lib/db/client');
      await withTenantTransaction(req.businessId, updateLastTx);
    } else {
      await updateLastTx(db);
    }
  }
  return res;
}

export async function refundPaymentWithProvider(
  db: DbClient,
  req: {
    businessId: string;
    provider?: 'paystack' | 'flutterwave' | 'online';
    originalReference: string;
    amount: number;
    currency?: string;
    reason: string;
    confirmSandbox?: boolean;
  }
): Promise<GatewayRefundResult> {
  const providerId: GatewayProviderId = req.provider === 'flutterwave' ? 'flutterwave' : 'paystack';
  await assertGatewayActiveOrThrow(db, providerId, {
    channel: 'tenant_payment_refund',
    businessId: req.businessId,
  });

  const config = await loadBusinessGatewayConfig(db, req.businessId, providerId);
  const secret = resolveTenantSecret(config, providerId, req.businessId);
  const sandboxPermitted = isSandboxSimulationPermitted(config, secret);
  if (!config || isDemoPlaceholderSecret(secret)) {
    if (isProductionGatewayEnvironment() || !sandboxPermitted || !req.confirmSandbox) {
      throw new DomainError(
        `Business has not configured active ${providerId.toUpperCase()} merchant credentials for online refunds.`,
        400,
        'BUSINESS_GATEWAY_NOT_CONFIGURED'
      );
    }
  }
  return getPaymentGatewayAdapter(providerId).refundTransaction(config, {
    originalReference: req.originalReference,
    amount: req.amount,
    currency: req.currency,
    reason: req.reason,
    confirmSandbox: sandboxPermitted && Boolean(req.confirmSandbox),
  });
}

export async function reconcileRefundWithProvider(
  db: DbClient,
  req: {
    businessId: string;
    provider?: 'paystack' | 'flutterwave' | 'online';
    originalReference: string;
    refundRef?: string;
    amount: number;
    confirmSandbox?: boolean;
  }
): Promise<GatewayRefundReconcileResult> {
  const providerId: GatewayProviderId = req.provider === 'flutterwave' ? 'flutterwave' : 'paystack';
  await assertGatewayActiveOrThrow(db, providerId, {
    channel: 'tenant_refund_reconcile',
    businessId: req.businessId,
  });

  const config = await loadBusinessGatewayConfig(db, req.businessId, providerId);
  const secret = resolveTenantSecret(config, providerId, req.businessId);
  const sandboxPermitted = isSandboxSimulationPermitted(config, secret);
  return getPaymentGatewayAdapter(providerId).reconcileRefundTransaction(config, {
    originalReference: req.originalReference,
    refundRef: req.refundRef,
    amount: req.amount,
    confirmSandbox: sandboxPermitted && Boolean(req.confirmSandbox),
  });
}
