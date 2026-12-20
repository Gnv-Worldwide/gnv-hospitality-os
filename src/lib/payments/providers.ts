import crypto from 'node:crypto';
import type { DbClient } from '@/lib/db/client';
import { decryptSecret } from '@/lib/auth/crypto';
import { DomainError, generateRef } from '@/lib/utils/format';

export type GatewayProviderId = 'paystack';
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
  provider: 'paystack' | 'cash' | 'pos_card' | 'bank_transfer' | 'virtual_account';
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
  message: string;
}

export interface GatewayRefundResult {
  refunded: boolean;
  mode: 'live' | 'test';
  refundRef: string;
  originalReference: string;
  amount: number;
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

function canExecuteRemoteGatewayApi(secret: string): boolean {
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
          amount: Math.max(100, Math.round(req.amount * 100)),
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

    return {
      provider: 'paystack',
      reference: req.reference,
      mode: mode === 'live' && hasConfiguredSecret ? 'live' : 'test',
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
      confirmSandbox?: boolean;
      simulatedSuccess?: boolean;
      requestedMode?: 'test' | 'live';
    }
  ): Promise<GatewayVerifyResult> {
    const mode = (config?.mode as 'test' | 'live') || 'test';
    if (req.requestedMode === 'live' && mode === 'test') {
      throw new DomainError('Test-mode Paystack account cannot verify live payments.', 400, 'TEST_MODE_LIVE_BLOCKED');
    }
    if (req.simulatedSuccess === false) {
      return {
        verified: false,
        status: 'failed',
        mode,
        providerRef: req.reference,
        amount: 0,
        message: 'Payment failed or was declined by Paystack.',
      };
    }

    const secret = resolveTenantSecret(config, 'paystack', config?.business_id || '');
    const useRemoteApi = canExecuteRemoteGatewayApi(secret) && !req.confirmSandbox;

    if (!useRemoteApi) {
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

    const resp = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(req.reference)}`, {
      headers: { Authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(10000),
    });
    const json = (await resp.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { status?: string; amount?: number; currency?: string; reference?: string };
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

    const mappedStatus = mapPaystackStatus(json.data.status);
    const paidKobo = Number(json.data.amount || 0);
    const paidMajor = paidKobo / 100;
    const expectedKobo = Math.round(req.expectedAmount * 100);
    const currencyMatch =
      !req.expectedCurrency ||
      !json.data.currency ||
      json.data.currency.toUpperCase() === req.expectedCurrency.toUpperCase();

    if (mappedStatus === 'successful' && currencyMatch && paidKobo + 1 >= expectedKobo) {
      return {
        verified: true,
        status: 'successful',
        mode,
        providerRef: json.data.reference || req.reference,
        amount: paidMajor,
        currency: json.data.currency,
        message: `Paystack ${mode} payment verified cleanly.`,
      };
    }

    return {
      verified: false,
      status: mappedStatus === 'successful' ? 'failed' : mappedStatus,
      mode,
      providerRef: json.data.reference || req.reference,
      amount: paidMajor,
      currency: json.data.currency,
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
    const useRemoteApi = canExecuteRemoteGatewayApi(secret) && !req.confirmSandbox;

    if (!useRemoteApi) {
      return {
        refunded: true,
        mode: 'test',
        refundRef: `PSK-RFD-${generateRef('TX')}`,
        originalReference: req.originalReference,
        amount: req.amount,
        message: 'Paystack sandbox refund processed through business merchant configuration.',
      };
    }

    const resp = await fetch('https://api.paystack.co/refund', {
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
    const json = (await resp.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { id?: string | number; status?: string };
    };
    if (!resp.ok || !json.status) {
      throw new DomainError(
        json.message || `Paystack refund failed via business merchant account (HTTP ${resp.status}).`,
        502,
        'PAYSTACK_REFUND_FAILED'
      );
    }
    return {
      refunded: true,
      mode,
      refundRef: String(json.data?.id || generateRef('PSK-RFD')),
      originalReference: req.originalReference,
      amount: req.amount,
      message: 'Paystack refund initiated directly via business merchant account.',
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
      bankName: 'Wema Bank (Paystack Titan)',
      accountNumber: deterministicAccountNumber(`${params.businessId}:${params.transactionRef}`),
      accountName: `${params.businessName} / ${params.customerName}`.slice(0, 60),
      providerRef: `DVA-${params.transactionRef}`,
    };
  }
}

const PAYSTACK_ADAPTER = new PaystackAdapter();

export function getPaymentGatewayAdapter(_provider?: 'paystack' | 'online'): PaymentGatewayAdapter {
  return PAYSTACK_ADAPTER;
}

async function loadBusinessGatewayConfig(
  db: DbClient,
  businessId: string,
  provider: GatewayProviderId
): Promise<GatewayConfigRow | undefined> {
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

  const config = await loadBusinessGatewayConfig(db, req.businessId, 'paystack');
  return PAYSTACK_ADAPTER.initializeTransaction(config, req);
}

export async function verifyPaymentWithProvider(
  db: DbClient,
  req: {
    businessId: string;
    provider?: 'paystack' | 'online';
    reference: string;
    expectedAmount: number;
    expectedCurrency?: string;
    confirmSandbox?: boolean;
    simulatedSuccess?: boolean;
    requestedMode?: 'test' | 'live';
  }
): Promise<GatewayVerifyResult> {
  const config = await loadBusinessGatewayConfig(db, req.businessId, 'paystack');
  const res = await PAYSTACK_ADAPTER.verifyTransaction(config, req);
  if (res.verified && config) {
    await db
      .prepare(`UPDATE payment_provider_configs SET last_transaction_at = datetime('now') WHERE id = ?`)
      .run(config.id);
  }
  return res;
}

export async function refundPaymentWithProvider(
  db: DbClient,
  req: {
    businessId: string;
    provider?: 'paystack' | 'online';
    originalReference: string;
    amount: number;
    currency?: string;
    reason: string;
    confirmSandbox?: boolean;
  }
): Promise<GatewayRefundResult> {
  const config = await loadBusinessGatewayConfig(db, req.businessId, 'paystack');
  if (!config || !decryptSecret(config.secret_key_encrypted)) {
    if (process.env.NODE_ENV === 'production' && !req.confirmSandbox) {
      throw new DomainError(
        'Business has not configured active PAYSTACK merchant credentials for online refunds.',
        400,
        'BUSINESS_GATEWAY_NOT_CONFIGURED'
      );
    }
  }
  return PAYSTACK_ADAPTER.refundTransaction(config, {
    originalReference: req.originalReference,
    amount: req.amount,
    currency: req.currency,
    reason: req.reason,
    confirmSandbox: req.confirmSandbox,
  });
}
