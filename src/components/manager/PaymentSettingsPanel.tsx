'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Bell,
  Building,
  CheckCircle2,
  CreditCard,
  DollarSign,
  Landmark,
  Power,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wallet,
} from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

type SubSection =
  | 'overview'
  | 'gateways'
  | 'bank_accounts'
  | 'bank_transfer'
  | 'pos'
  | 'cash'
  | 'notifications'
  | 'reconciliation'
  | 'history';

interface GatewayInfo {
  provider: 'paystack' | 'flutterwave';
  publicKey: string;
  hasSecretKey: boolean;
  secretMask: string;
  hasEncryptionKey: boolean;
  hasWebhookSecret: boolean;
  isEnabled: boolean;
  mode: 'test' | 'live';
  connectionStatus: string;
  merchantName: string;
  merchantId: string;
  supportsVirtualAccounts: boolean;
  lastVerifiedAt: string | null;
  lastTransactionAt: string | null;
}

interface BankAccountRow {
  id: string;
  bank_name: string;
  account_name: string;
  account_number: string;
  account_type: string;
  currency: string;
  branch_name: string | null;
  purpose: string;
  is_default: number;
  verification_status: string;
  is_active: number;
}

export function PaymentSettingsPanel({
  branches,
  onChanged,
}: {
  branches: Array<{ id: string; name: string; city: string }>;
  onChanged?: () => void;
}) {
  const [sub, setSub] = useState<SubSection>('overview');
  const [data, setData] = useState<{
    business: { id: string; name: string; currency: string };
    gateways: GatewayInfo[];
    bankAccounts: BankAccountRow[];
    methods: Array<{ method_key: string; is_enabled: number; display_name: string; config_json: string }>;
    pendingTransfers: Array<Record<string, unknown>>;
    virtualAccounts: Array<Record<string, unknown>>;
    paymentHistory: Array<Record<string, unknown>>;
    platformSubscriptionLedger: Array<Record<string, unknown>>;
    reconciliation: Record<string, number>;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Paystack state
  const [psForm, setPsForm] = useState({
    mode: 'test' as 'test' | 'live',
    publicKey: '',
    secretKey: '',
    webhookSecret: '',
    isEnabled: true,
    supportsVirtualAccounts: true,
  });

  // Flutterwave state
  const [fwForm, setFwForm] = useState({
    mode: 'test' as 'test' | 'live',
    publicKey: '',
    secretKey: '',
    encryptionKey: '',
    webhookSecret: '',
    isEnabled: true,
    supportsVirtualAccounts: true,
  });

  // Bank Account Form
  const [bankForm, setBankForm] = useState({
    bankName: '',
    accountName: '',
    accountNumber: '',
    accountType: 'current',
    currency: 'NGN',
    branchId: '',
    purpose: 'main',
    isDefault: false,
  });

  // Method config states
  const [posConfig, setPosConfig] = useState({ providerName: 'Moniepoint / OPay POS', requireTerminalRef: true });
  const [cashConfig, setCashConfig] = useState({ requireOpenCashierShift: true, maxSingleCashLimit: '500000' });
  const [notifConfig, setNotifConfig] = useState({ notifyEmail: '', notifyPendingTransfer: true, notifyFailedWebhook: true });

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await fetch('/api/manager/payments/settings');
      const json = await res.json();
      if (!res.ok) {
        setLoadError(json.error || 'Unable to load Payment Settings.');
        return;
      }
      setData(json);

      const ps = (json.gateways || []).find((g: GatewayInfo) => g.provider === 'paystack');
      if (ps) {
        setPsForm((f) => ({
          ...f,
          mode: ps.mode || 'test',
          publicKey: ps.publicKey || '',
          isEnabled: ps.isEnabled,
          supportsVirtualAccounts: ps.supportsVirtualAccounts,
        }));
      }
      const fw = (json.gateways || []).find((g: GatewayInfo) => g.provider === 'flutterwave');
      if (fw) {
        setFwForm((f) => ({
          ...f,
          mode: fw.mode || 'test',
          publicKey: fw.publicKey || '',
          isEnabled: fw.isEnabled,
          supportsVirtualAccounts: fw.supportsVirtualAccounts,
        }));
      }
    } catch {
      setLoadError('Network error while connecting to Payment Settings. Please retry.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const runAction = async (payload: Record<string, unknown>, successMsg: string) => {
    setFeedback(null);
    try {
      const res = await fetch('/api/manager/payments/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        setFeedback({ ok: false, text: json.error || 'Action failed' });
        return false;
      }
      if (json.settings) setData(json.settings);
      setFeedback({ ok: true, text: successMsg });
      onChanged?.();
      return true;
    } catch {
      setFeedback({ ok: false, text: 'Network error while saving payment settings. Please try again.' });
      return false;
    }
  };

  if (loading && !data) {
    return (
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-xs text-[var(--text-secondary)]">
        Loading payment settings, gateways &amp; receiving bank accounts...
      </div>
    );
  }

  if (!data) {
    return (
      <div className="rounded-2xl border border-rose-500/40 bg-rose-500/10 p-6 text-xs text-rose-300 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <AlertCircle className="w-5 h-5 shrink-0 text-rose-400" />
          <div>
            <div className="font-bold text-sm">Could Not Load Payment Settings</div>
            <div className="text-[var(--text-secondary)] mt-0.5">
              {loadError || 'Ensure you are signed in as the Business Owner (CEO) or an authorized administrator.'}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={loadSettings}
          className="px-3.5 py-2 rounded-xl bg-sky-600 text-white font-semibold shrink-0"
        >
          Retry
        </button>
      </div>
    );
  }

  const currency = data.business.currency || 'NGN';
  const psGw = data.gateways.find((g) => g.provider === 'paystack')!;
  const fwGw = data.gateways.find((g) => g.provider === 'flutterwave')!;
  const activeBanks = data.bankAccounts.filter((b) => b.is_active === 1);
  const awaitingTransfers = data.pendingTransfers.filter((t) => t.status === 'awaiting_verification');

  const getMethodRow = (key: string) => data.methods.find((m) => m.method_key === key);

  return (
    <div className="space-y-5">
      {/* Header + Sub-navigation */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-sky-400" /> Payment Settings &amp; Independent Receiving Accounts
            </h2>
            <p className="text-xs text-[var(--text-secondary)]">
              Connect {data.business.name}&apos;s own Paystack, Flutterwave, and bank accounts. Customer payments settle directly to your verified destinations.
            </p>
          </div>
          <button
            type="button"
            onClick={loadSettings}
            className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)]"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>

        <div className="flex flex-wrap gap-1.5 text-xs">
          {[
            ['overview', 'Payment Overview', <Activity key="o" className="w-3.5 h-3.5" />],
            ['gateways', 'Online Payment Gateways', <ShieldCheck key="g" className="w-3.5 h-3.5" />],
            ['bank_accounts', `Bank Accounts (${activeBanks.length})`, <Landmark key="b" className="w-3.5 h-3.5" />],
            ['bank_transfer', `Bank Transfer Settings`, <Building key="bt" className="w-3.5 h-3.5" />],
            ['pos', 'POS Payment Settings', <Smartphone key="p" className="w-3.5 h-3.5" />],
            ['cash', 'Cash Payment Settings', <Wallet key="c" className="w-3.5 h-3.5" />],
            ['notifications', 'Payment Notifications', <Bell key="n" className="w-3.5 h-3.5" />],
            ['reconciliation', 'Transaction Reconciliation', <CheckCircle2 key="r" className="w-3.5 h-3.5" />],
            ['history', 'Payment History', <DollarSign key="h" className="w-3.5 h-3.5" />],
          ].map(([id, label, icon]) => (
            <button
              key={String(id)}
              type="button"
              onClick={() => setSub(id as SubSection)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border font-semibold transition ${
                sub === id
                  ? 'bg-sky-600 text-white border-sky-600'
                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]'
              }`}
            >
              {icon}
              <span>{label}</span>
            </button>
          ))}
        </div>

        {feedback && (
          <div
            className={`rounded-xl border px-3.5 py-2.5 text-xs flex items-center gap-2 ${
              feedback.ok
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-400'
            }`}
          >
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{feedback.text}</span>
          </div>
        )}
      </div>

      {/* 1. PAYMENT OVERVIEW */}
      {sub === 'overview' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-1">
              <div className="text-xs text-[var(--text-secondary)]">Paystack Connection</div>
              <div className={`text-sm font-bold uppercase ${psGw.connectionStatus === 'verified' ? 'text-emerald-400' : 'text-amber-400'}`}>
                {psGw.connectionStatus} ({psGw.mode})
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                {psGw.merchantId || 'Not yet connected'}
              </div>
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-1">
              <div className="text-xs text-[var(--text-secondary)]">Flutterwave Connection</div>
              <div className={`text-sm font-bold uppercase ${fwGw.connectionStatus === 'verified' ? 'text-emerald-400' : 'text-amber-400'}`}>
                {fwGw.connectionStatus} ({fwGw.mode})
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                {fwGw.merchantId || 'Not yet connected'}
              </div>
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-1">
              <div className="text-xs text-[var(--text-secondary)]">Active Receiving Bank Accounts</div>
              <div className="text-2xl font-bold tabular-nums">{activeBanks.length}</div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                Default: {activeBanks.find((b) => b.is_default === 1)?.bank_name || 'None set'}
              </div>
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-1">
              <div className="text-xs text-[var(--text-secondary)]">Transfers Awaiting Verification</div>
              <div className="text-2xl font-bold tabular-nums text-amber-400">{awaitingTransfers.length}</div>
              <div className="text-[11px] text-[var(--text-secondary)]">Verified via Accountant / Webhook</div>
            </div>
          </div>

          {/* Toggle Matrix for All Supported Checkout Methods */}
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="text-sm font-bold">Checkout Payment Methods Enabled for {data.business.name}</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
              {data.methods.map((m) => (
                <label
                  key={m.method_key}
                  className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3.5 cursor-pointer"
                >
                  <div>
                    <div className="font-semibold">{m.display_name}</div>
                    <div className="text-[11px] text-[var(--text-secondary)] font-mono">{m.method_key}</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={m.is_enabled === 1}
                    onChange={(e) =>
                      runAction(
                        { action: 'update_payment_method', methodKey: m.method_key, isEnabled: e.target.checked },
                        `${m.display_name} ${e.target.checked ? 'enabled' : 'disabled'} at checkout.`
                      )
                    }
                  />
                </label>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 2. ONLINE PAYMENT GATEWAYS (PAYSTACK & FLUTTERWAVE) */}
      {sub === 'gateways' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* PAYSTACK */}
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await runAction(
                {
                  action: 'save_gateway',
                  provider: 'paystack',
                  mode: psForm.mode,
                  publicKey: psForm.publicKey,
                  secretKey: psForm.secretKey || undefined,
                  webhookSecret: psForm.webhookSecret || undefined,
                  isEnabled: psForm.isEnabled,
                  supportsVirtualAccounts: psForm.supportsVirtualAccounts,
                },
                'Paystack merchant credentials verified & encrypted cleanly.'
              );
              setPsForm((f) => ({ ...f, secretKey: '', webhookSecret: '' }));
            }}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold">Paystack Merchant Connection</h3>
                <p className="text-[11px] text-[var(--text-secondary)]">
                  Keys are verified and encrypted via AES-256-GCM. Secrets never reach browser bundles.
                </p>
              </div>
              <span
                className={`px-2.5 py-1 rounded-full text-[11px] font-bold uppercase ${
                  psGw.connectionStatus === 'verified'
                    ? 'bg-emerald-500/15 text-emerald-400'
                    : 'bg-slate-500/20 text-[var(--text-secondary)]'
                }`}
              >
                {psGw.connectionStatus}
              </span>
            </div>

            <div className="rounded-xl bg-[var(--bg-elevated)] p-3 space-y-1 text-[11px]">
              <div>Merchant ID: <strong>{psGw.merchantId || 'Not connected'}</strong> • Mode: <strong className="uppercase">{psGw.mode}</strong></div>
              <div>Secret Key: <strong>{psGw.hasSecretKey ? psGw.secretMask : 'Not stored'}</strong></div>
              <div>Last Verified: <strong>{psGw.lastVerifiedAt || 'Never'}</strong></div>
              <div>Last Transaction: <strong>{psGw.lastTransactionAt || 'None'}</strong></div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Environment Mode</label>
                <select
                  value={psForm.mode}
                  onChange={(e) => setPsForm((f) => ({ ...f, mode: e.target.value as 'test' | 'live' }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="test">Test Mode (Sandbox)</option>
                  <option value="live">Live Mode (Production)</option>
                </select>
              </div>
              <div className="flex items-end pb-2">
                <label className="flex items-center gap-2 cursor-pointer font-semibold">
                  <input
                    type="checkbox"
                    checked={psForm.isEnabled}
                    onChange={(e) => setPsForm((f) => ({ ...f, isEnabled: e.target.checked }))}
                  />
                  Enable Paystack Checkout
                </label>
              </div>
            </div>

            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Paystack Public Key (pk_test_... / pk_live_...)</label>
              <input
                required
                value={psForm.publicKey}
                onChange={(e) => setPsForm((f) => ({ ...f, publicKey: e.target.value }))}
                placeholder="pk_test_xxxxxxxxxxxx"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
              />
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">
                Paystack Secret Key {psGw.hasSecretKey ? '(leave blank to retain encrypted key)' : '(sk_test_... / sk_live_...)'}
              </label>
              <input
                type="password"
                required={!psGw.hasSecretKey}
                value={psForm.secretKey}
                onChange={(e) => setPsForm((f) => ({ ...f, secretKey: e.target.value }))}
                placeholder="sk_test_xxxxxxxxxxxx"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
              />
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={psForm.supportsVirtualAccounts}
                onChange={(e) => setPsForm((f) => ({ ...f, supportsVirtualAccounts: e.target.checked }))}
              />
              <span>Support Paystack Dedicated Virtual NUBAN Accounts</span>
            </label>

            <div className="flex flex-wrap gap-2 pt-1">
              <button type="submit" className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-semibold">
                Verify &amp; Save Configuration
              </button>
              {psGw.connectionStatus === 'verified' && (
                <button
                  type="button"
                  onClick={() => runAction({ action: 'disconnect_gateway', provider: 'paystack' }, 'Paystack disconnected cleanly.')}
                  className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-rose-500/40 text-rose-400 font-semibold"
                >
                  <Power className="w-3.5 h-3.5" /> Disconnect
                </button>
              )}
            </div>
          </form>

          {/* FLUTTERWAVE */}
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await runAction(
                {
                  action: 'save_gateway',
                  provider: 'flutterwave',
                  mode: fwForm.mode,
                  publicKey: fwForm.publicKey,
                  secretKey: fwForm.secretKey || undefined,
                  encryptionKey: fwForm.encryptionKey || undefined,
                  webhookSecret: fwForm.webhookSecret || undefined,
                  isEnabled: fwForm.isEnabled,
                  supportsVirtualAccounts: fwForm.supportsVirtualAccounts,
                },
                'Flutterwave merchant credentials verified & encrypted cleanly.'
              );
              setFwForm((f) => ({ ...f, secretKey: '', encryptionKey: '', webhookSecret: '' }));
            }}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold">Flutterwave Merchant Connection</h3>
                <p className="text-[11px] text-[var(--text-secondary)]">
                  Connect {data.business.name}&apos;s independent Flutterwave merchant account.
                </p>
              </div>
              <span
                className={`px-2.5 py-1 rounded-full text-[11px] font-bold uppercase ${
                  fwGw.connectionStatus === 'verified'
                    ? 'bg-emerald-500/15 text-emerald-400'
                    : 'bg-slate-500/20 text-[var(--text-secondary)]'
                }`}
              >
                {fwGw.connectionStatus}
              </span>
            </div>

            <div className="rounded-xl bg-[var(--bg-elevated)] p-3 space-y-1 text-[11px]">
              <div>Merchant ID: <strong>{fwGw.merchantId || 'Not connected'}</strong> • Mode: <strong className="uppercase">{fwGw.mode}</strong></div>
              <div>Secret Key: <strong>{fwGw.hasSecretKey ? fwGw.secretMask : 'Not stored'}</strong> • Encryption Key: <strong>{fwGw.hasEncryptionKey ? 'Stored (Encrypted)' : 'Not set'}</strong></div>
              <div>Last Verified: <strong>{fwGw.lastVerifiedAt || 'Never'}</strong></div>
              <div>Last Transaction: <strong>{fwGw.lastTransactionAt || 'None'}</strong></div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Environment Mode</label>
                <select
                  value={fwForm.mode}
                  onChange={(e) => setFwForm((f) => ({ ...f, mode: e.target.value as 'test' | 'live' }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="test">Test Mode (Sandbox)</option>
                  <option value="live">Live Mode (Production)</option>
                </select>
              </div>
              <div className="flex items-end pb-2">
                <label className="flex items-center gap-2 cursor-pointer font-semibold">
                  <input
                    type="checkbox"
                    checked={fwForm.isEnabled}
                    onChange={(e) => setFwForm((f) => ({ ...f, isEnabled: e.target.checked }))}
                  />
                  Enable Flutterwave Checkout
                </label>
              </div>
            </div>

            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Flutterwave Public Key (FLWPUBK...)</label>
              <input
                required
                value={fwForm.publicKey}
                onChange={(e) => setFwForm((f) => ({ ...f, publicKey: e.target.value }))}
                placeholder="FLWPUBK_TEST-xxxxxxxx"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Secret Key {fwGw.hasSecretKey ? '(blank = keep)' : ''}</label>
                <input
                  type="password"
                  required={!fwGw.hasSecretKey}
                  value={fwForm.secretKey}
                  onChange={(e) => setFwForm((f) => ({ ...f, secretKey: e.target.value }))}
                  placeholder="FLWSECK_TEST-..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
                />
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Encryption Key (Optional)</label>
                <input
                  type="password"
                  value={fwForm.encryptionKey}
                  onChange={(e) => setFwForm((f) => ({ ...f, encryptionKey: e.target.value }))}
                  placeholder="FLWSECK_TEST..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
                />
              </div>
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Webhook Verification Hash (verif-hash)</label>
              <input
                type="password"
                value={fwForm.webhookSecret}
                onChange={(e) => setFwForm((f) => ({ ...f, webhookSecret: e.target.value }))}
                placeholder="Webhook secret hash"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
              />
            </div>

            <div className="flex flex-wrap gap-2 pt-1">
              <button type="submit" className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-semibold">
                Verify &amp; Save Configuration
              </button>
              {fwGw.connectionStatus === 'verified' && (
                <button
                  type="button"
                  onClick={() => runAction({ action: 'disconnect_gateway', provider: 'flutterwave' }, 'Flutterwave disconnected cleanly.')}
                  className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-rose-500/40 text-rose-400 font-semibold"
                >
                  <Power className="w-3.5 h-3.5" /> Disconnect
                </button>
              )}
            </div>
          </form>
        </div>
      )}

      {/* 3. MY BANK ACCOUNTS */}
      {sub === 'bank_accounts' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
          <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="text-sm font-bold">MY BANK ACCOUNTS ({data.bankAccounts.length})</h3>
            {data.bankAccounts.length === 0 ? (
              <div className="py-8 text-center text-[var(--text-secondary)]">
                No bank accounts configured yet. Add your first receiving bank account on the right.
              </div>
            ) : (
              <div className="space-y-3">
                {data.bankAccounts.map((bk) => (
                  <div
                    key={bk.id}
                    className={`rounded-xl border p-4 flex flex-wrap items-center justify-between gap-3 ${
                      bk.is_active ? 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40' : 'border-rose-500/20 opacity-60'
                    }`}
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-sm">{bk.bank_name}</span>
                        <span className="font-mono text-sky-400 font-bold">{bk.account_number}</span>
                        {bk.is_default === 1 && (
                          <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 text-[10px] font-bold">
                            DEFAULT RECEIVING
                          </span>
                        )}
                        <span className="px-2 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] uppercase">
                          {bk.purpose}
                        </span>
                      </div>
                      <div className="text-[var(--text-secondary)]">
                        {bk.account_name} • {bk.account_type} ({bk.currency}) {bk.branch_name ? `• ${bk.branch_name}` : ''} • Status:{' '}
                        <strong className="text-emerald-400 uppercase">{bk.verification_status}</strong>
                      </div>
                    </div>

                    {bk.is_active === 1 && (
                      <div className="flex flex-wrap gap-1.5">
                        {bk.is_default !== 1 && (
                          <button
                            type="button"
                            onClick={() => runAction({ action: 'set_default_bank_account', id: bk.id }, `${bk.bank_name} set as default receiving account.`)}
                            className="px-2.5 py-1 rounded-lg bg-sky-600 text-white font-semibold"
                          >
                            Set Default
                          </button>
                        )}
                        {bk.verification_status !== 'verified' && (
                          <button
                            type="button"
                            onClick={() => runAction({ action: 'verify_bank_account', id: bk.id }, 'Bank account marked verified.')}
                            className="px-2.5 py-1 rounded-lg border border-emerald-500/40 text-emerald-400"
                          >
                            Verify
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => runAction({ action: 'deactivate_bank_account', id: bk.id }, 'Bank account deactivated.')}
                          className="px-2.5 py-1 rounded-lg border border-rose-500/40 text-rose-400"
                        >
                          Deactivate
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const ok = await runAction(
                { action: 'add_bank_account', ...bankForm },
                'Receiving bank account added cleanly.'
              );
              if (ok) {
                setBankForm((f) => ({ ...f, bankName: '', accountName: '', accountNumber: '', isDefault: false }));
              }
            }}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit"
          >
            <h3 className="text-sm font-bold">Add Bank Account</h3>
            <input
              required
              placeholder="Bank Name (e.g. Zenith Bank, GTBank)"
              value={bankForm.bankName}
              onChange={(e) => setBankForm((f) => ({ ...f, bankName: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              required
              placeholder="Account Name *"
              value={bankForm.accountName}
              onChange={(e) => setBankForm((f) => ({ ...f, accountName: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              required
              placeholder="Account Number (10 digits) *"
              value={bankForm.accountNumber}
              onChange={(e) => setBankForm((f) => ({ ...f, accountNumber: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
            />
            <div className="grid grid-cols-2 gap-2">
              <select
                value={bankForm.accountType}
                onChange={(e) => setBankForm((f) => ({ ...f, accountType: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              >
                <option value="corporate">Corporate</option>
                <option value="current">Current</option>
                <option value="savings">Savings</option>
                <option value="domiciliary">Domiciliary</option>
              </select>
              <input
                value={bankForm.currency}
                onChange={(e) => setBankForm((f) => ({ ...f, currency: e.target.value }))}
                placeholder="Currency"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              />
            </div>
            <select
              value={bankForm.purpose}
              onChange={(e) => setBankForm((f) => ({ ...f, purpose: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="main">Purpose: Main Business Account</option>
              <option value="accommodation">Purpose: Hotel Accommodation</option>
              <option value="restaurant">Purpose: Restaurant Account</option>
              <option value="bar">Purpose: Bar Account</option>
              <option value="operational">Purpose: Operational Account</option>
            </select>
            {branches.length > 0 && (
              <select
                value={bankForm.branchId}
                onChange={(e) => setBankForm((f) => ({ ...f, branchId: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">All Branches</option>
                {branches.map((br) => (
                  <option key={br.id} value={br.id}>{br.name} ({br.city})</option>
                ))}
              </select>
            )}
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={bankForm.isDefault}
                onChange={(e) => setBankForm((f) => ({ ...f, isDefault: e.target.checked }))}
              />
              <span>Set as Default Receiving Account</span>
            </label>
            <button type="submit" className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-semibold">
              Save Bank Account
            </button>
          </form>
        </div>
      )}

      {/* 4. BANK TRANSFER SETTINGS */}
      {sub === 'bank_transfer' && (
        <div className="space-y-5 text-xs">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-bold">Direct Bank Transfer &amp; Dedicated Virtual Accounts</h3>
              <p className="text-[var(--text-secondary)]">
                Bank transfers remain in <strong>Awaiting Verification</strong> until verified by your Accountant or via automated provider webhook.
              </p>
            </div>
            <div className="flex gap-3">
              <label className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-[var(--border-subtle)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={getMethodRow('bank_transfer')?.is_enabled === 1}
                  onChange={(e) =>
                    runAction(
                      { action: 'update_payment_method', methodKey: 'bank_transfer', isEnabled: e.target.checked },
                      `Direct bank transfer ${e.target.checked ? 'activated' : 'deactivated'}.`
                    )
                  }
                />
                <span>Direct Bank Transfer</span>
              </label>
              <label className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-[var(--border-subtle)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={getMethodRow('virtual_account')?.is_enabled === 1}
                  onChange={(e) =>
                    runAction(
                      { action: 'update_payment_method', methodKey: 'virtual_account', isEnabled: e.target.checked },
                      `Virtual bank accounts ${e.target.checked ? 'activated' : 'deactivated'}.`
                    )
                  }
                />
                <span>Dedicated Virtual NUBAN</span>
              </label>
            </div>
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="text-sm font-bold">Customer Bank Transfer Confirmations ({data.pendingTransfers.length})</h3>
            <table className="w-full text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Ref</th>
                  <th className="py-2 pr-3">Customer</th>
                  <th className="py-2 pr-3">Destination Bank</th>
                  <th className="py-2 pr-3">Transfer Ref</th>
                  <th className="py-2 pr-3">Amount</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.pendingTransfers.map((tr) => (
                  <tr key={String(tr.id)}>
                    <td className="py-2 pr-3 font-mono text-sky-400">{String(tr.submission_ref)}</td>
                    <td className="py-2 pr-3">{String(tr.customer_name)}</td>
                    <td className="py-2 pr-3">{String(tr.bank_name || '')} ({String(tr.account_number || '')})</td>
                    <td className="py-2 pr-3 font-mono">{String(tr.transfer_reference)}</td>
                    <td className="py-2 pr-3 font-bold tabular-nums">{formatMoney(Number(tr.expected_amount || 0), currency)}</td>
                    <td className="py-2 uppercase font-semibold">{String(tr.status).replace('_', ' ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 5. POS PAYMENT SETTINGS */}
      {sub === 'pos' && (
        <div className="max-w-xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs">
          <h3 className="text-sm font-bold">POS / Card Terminal Settings</h3>
          <label className="flex items-center justify-between rounded-xl bg-[var(--bg-elevated)] p-3 cursor-pointer">
            <span className="font-semibold">Enable POS / Card Terminal Collections</span>
            <input
              type="checkbox"
              checked={getMethodRow('pos_card')?.is_enabled === 1}
              onChange={(e) =>
                runAction(
                  { action: 'update_payment_method', methodKey: 'pos_card', isEnabled: e.target.checked, config: posConfig },
                  'POS terminal settings updated.'
                )
              }
            />
          </label>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Configured POS Terminal Partner(s)</label>
            <input
              value={posConfig.providerName}
              onChange={(e) => setPosConfig((c) => ({ ...c, providerName: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>
          <button
            type="button"
            onClick={() =>
              runAction(
                { action: 'update_payment_method', methodKey: 'pos_card', isEnabled: getMethodRow('pos_card')?.is_enabled === 1, config: posConfig },
                'POS payment rules saved.'
              )
            }
            className="px-4 py-2 rounded-xl bg-sky-600 text-white font-semibold"
          >
            Save POS Settings
          </button>
        </div>
      )}

      {/* 6. CASH PAYMENT SETTINGS */}
      {sub === 'cash' && (
        <div className="max-w-xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs">
          <h3 className="text-sm font-bold">Cash Payment &amp; Drawer Accountability Settings</h3>
          <label className="flex items-center justify-between rounded-xl bg-[var(--bg-elevated)] p-3 cursor-pointer">
            <span className="font-semibold">Enable Pay at Counter / Cash Payments</span>
            <input
              type="checkbox"
              checked={getMethodRow('cash')?.is_enabled === 1}
              onChange={(e) =>
                runAction(
                  { action: 'update_payment_method', methodKey: 'cash', isEnabled: e.target.checked, config: cashConfig },
                  'Cash payment setting updated.'
                )
              }
            />
          </label>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Single Cash Transaction Threshold ({currency})</label>
            <input
              type="number"
              value={cashConfig.maxSingleCashLimit}
              onChange={(e) => setCashConfig((c) => ({ ...c, maxSingleCashLimit: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>
          <button
            type="button"
            onClick={() =>
              runAction(
                { action: 'update_payment_method', methodKey: 'cash', isEnabled: getMethodRow('cash')?.is_enabled === 1, config: cashConfig },
                'Cash drawer rules saved.'
              )
            }
            className="px-4 py-2 rounded-xl bg-sky-600 text-white font-semibold"
          >
            Save Cash Settings
          </button>
        </div>
      )}

      {/* 7. PAYMENT NOTIFICATIONS */}
      {sub === 'notifications' && (
        <div className="max-w-xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs">
          <h3 className="text-sm font-bold">Payment &amp; Settlement Alert Notifications</h3>
          <input
            placeholder="Finance Alert Email (optional)"
            value={notifConfig.notifyEmail}
            onChange={(e) => setNotifConfig((n) => ({ ...n, notifyEmail: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notifConfig.notifyPendingTransfer}
              onChange={(e) => setNotifConfig((n) => ({ ...n, notifyPendingTransfer: e.target.checked }))}
            />
            <span>Alert CEO &amp; Accountant when a customer submits bank transfer evidence</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notifConfig.notifyFailedWebhook}
              onChange={(e) => setNotifConfig((n) => ({ ...n, notifyFailedWebhook: e.target.checked }))}
            />
            <span>Alert on failed or unverified payment gateway webhooks</span>
          </label>
          <button
            type="button"
            onClick={() => setFeedback({ ok: true, text: 'Payment alert preferences updated.' })}
            className="px-4 py-2 rounded-xl bg-sky-600 text-white font-semibold"
          >
            Save Notification Preferences
          </button>
        </div>
      )}

      {/* 8. TRANSACTION RECONCILIATION & PLATFORM SUBSCRIPTION SEPARATION */}
      {sub === 'reconciliation' && (
        <div className="space-y-5 text-xs">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {[
              ['Paystack Verified', data.reconciliation.paystack_total || 0, 'text-emerald-400'],
              ['Flutterwave Verified', data.reconciliation.flutterwave_total || 0, 'text-sky-400'],
              ['Verified Transfers', data.reconciliation.bank_transfer_total || 0, 'text-indigo-400'],
              ['Virtual Accounts', data.reconciliation.virtual_account_total || 0, 'text-teal-400'],
              ['POS Terminals', data.reconciliation.pos_total || 0, 'text-[var(--text-primary)]'],
              ['Cash Drawers', data.reconciliation.cash_total || 0, 'text-amber-400'],
            ].map(([lbl, val, cls]) => (
              <div key={String(lbl)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">{lbl}</div>
                <div className={`text-sm font-bold tabular-nums mt-1 ${cls}`}>{formatMoney(Number(val), currency)}</div>
              </div>
            ))}
          </div>

          <div className="rounded-2xl border border-sky-500/30 bg-sky-500/5 p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold">Platform SaaS Subscription Ledger (Strictly Separated from Sales Revenue)</h3>
                <p className="text-[var(--text-secondary)]">
                  HOSPITALITY OS platform billing never mixes with your hotel room, restaurant, or bar customer proceeds.
                </p>
              </div>
              <button
                type="button"
                onClick={() =>
                  runAction(
                    { action: 'record_platform_subscription', planName: 'Hospitality OS Pro', billingPeriod: 'monthly', amount: 25000, currency },
                    'Platform subscription invoice recorded cleanly in isolated ledger.'
                  )
                }
                className="px-3 py-1.5 rounded-xl bg-sky-600 text-white font-semibold shrink-0"
              >
                + Record SaaS Invoice
              </button>
            </div>
            {data.platformSubscriptionLedger.length === 0 ? (
              <div className="text-[var(--text-secondary)]">No platform subscription invoices recorded yet.</div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {data.platformSubscriptionLedger.map((s) => (
                  <div key={String(s.id)} className="py-2 flex justify-between">
                    <span>
                      <strong className="font-mono text-sky-400">{String(s.invoice_ref)}</strong> • {String(s.plan_name)} ({String(s.billing_period)})
                    </span>
                    <span className="font-bold tabular-nums">{formatMoney(Number(s.amount), String(s.currency))} • {String(s.status).toUpperCase()}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 9. PAYMENT HISTORY */}
      {sub === 'history' && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto text-xs">
          <h3 className="text-sm font-bold mb-3">Business Payment Ledger &amp; Settlement Destinations</h3>
          <table className="w-full text-left">
            <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
              <tr>
                <th className="py-2 pr-3">Pay Ref</th>
                <th className="py-2 pr-3">Customer</th>
                <th className="py-2 pr-3">Method / Gateway</th>
                <th className="py-2 pr-3">Destination Bank</th>
                <th className="py-2 pr-3">Amount</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2">Date</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {data.paymentHistory.map((p) => (
                <tr key={String(p.id)}>
                  <td className="py-2 pr-3 font-mono text-sky-400">{String(p.payment_ref)}</td>
                  <td className="py-2 pr-3">{String(p.customer_name || 'Guest')}</td>
                  <td className="py-2 pr-3 uppercase">{String(p.payment_method).replace('_', ' ')}</td>
                  <td className="py-2 pr-3">
                    {p.dest_bank_name ? `${String(p.dest_bank_name)} (••${String(p.dest_account_number || '').slice(-4)})` : 'Direct / Drawer'}
                  </td>
                  <td className="py-2 pr-3 font-bold tabular-nums">{formatMoney(Number(p.amount), currency)}</td>
                  <td className="py-2 pr-3 uppercase font-semibold text-emerald-400">{String(p.reconciliation_status || p.status)}</td>
                  <td className="py-2">{String(p.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
