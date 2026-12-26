'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, CreditCard, ExternalLink, ShieldCheck, X } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

export interface PendingGatewaySession {
  orderId?: string;
  reservationId?: string;
  qrToken?: string;
  autoVerify?: boolean;
  entityRef: string;
  businessName: string;
  amount: number;
  currency: string;
  provider: 'paystack' | 'online';
  gatewayRef: string;
  mode: 'live' | 'test' | 'offline_channel';
  authorizationUrl?: string;
  requiresExternalRedirect?: boolean;
  instructions: string;
}

export function PaymentVerificationModal({
  session,
  onVerified,
  onClose,
}: {
  session: PendingGatewaySession;
  onVerified: (receiptNumber: string) => void;
  onClose: () => void;
}) {
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState('');
  const autoTriggeredRef = useRef(false);

  const handleVerify = useCallback(async () => {
    setVerifying(true);
    setError('');
    try {
      const endpoint = session.qrToken ? '/api/public/qr/order/verify' : '/api/customer/payments/verify';
      const payload = session.qrToken
        ? {
            qrToken: session.qrToken,
            orderId: session.orderId,
            gatewayRef: session.gatewayRef,
            confirmSandbox: !session.requiresExternalRedirect,
          }
        : {
            orderId: session.orderId,
            reservationId: session.reservationId,
            provider: session.provider,
            gatewayRef: session.gatewayRef,
            confirmSandbox: !session.requiresExternalRedirect,
          };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || 'Payment verification failed. Please retry.');
        return;
      }
      onVerified(json.receiptNumber || session.gatewayRef);
    } finally {
      setVerifying(false);
    }
  }, [onVerified, session]);

  useEffect(() => {
    if (session.autoVerify && !autoTriggeredRef.current) {
      autoTriggeredRef.current = true;
      void handleVerify();
    }
  }, [handleVerify, session.autoVerify]);

  return (
    <div className="fixed inset-0 z-[75] flex items-center justify-center bg-black/65 p-4" onClick={onClose}>
      <div
        className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-sky-500/15 text-sky-400 flex items-center justify-center">
              <CreditCard className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-base">Complete {session.provider.toUpperCase()} Payment</h3>
              <p className="text-xs text-[var(--text-secondary)]">
                {session.businessName} • Ref: <span className="font-mono">{session.entityRef}</span>
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg hover:bg-[var(--bg-elevated)]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="rounded-xl bg-[var(--bg-elevated)] p-4 space-y-2 text-xs">
          <div className="flex justify-between">
            <span className="text-[var(--text-secondary)]">Amount Due</span>
            <span className="text-lg font-bold text-emerald-400 tabular-nums">
              {formatMoney(session.amount, session.currency)}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-[var(--text-secondary)]">Gateway Reference</span>
            <span className="font-mono font-semibold">{session.gatewayRef}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-[var(--text-secondary)]">Gateway Mode</span>
            <span className="uppercase font-semibold text-sky-400">{session.mode}</span>
          </div>
        </div>

        <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-300 flex items-start gap-2">
          <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            Orders and bookings are only marked <strong>PAID</strong> after verified gateway confirmation.{' '}
            {session.instructions}
          </span>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-400">{error}</div>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl border border-[var(--border-subtle)] text-xs font-medium"
          >
            Pay Later / Counter
          </button>
          {session.authorizationUrl && (
            <a
              href={session.authorizationUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Open {session.provider.toUpperCase()} Checkout
            </a>
          )}
          <button
            type="button"
            disabled={verifying}
            onClick={handleVerify}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold disabled:opacity-50"
          >
            <CheckCircle2 className="w-4 h-4" />
            {verifying
              ? 'Verifying Payment...'
              : session.authorizationUrl
                ? 'Verify Completed Payment'
                : 'Verify Sandbox Payment'}
          </button>
        </div>
      </div>
    </div>
  );
}
