'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { BrandLogo } from '@/components/ui/BrandLogo';

export default function QrScanRedirectPage() {
  const { token } = useParams<{ token: string }>();
  const router = useRouter();
  const [error, setError] = useState('');

  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  const load = useCallback(async () => {
    setError('');
    setLoadError(null);
    const normalizedToken = decodeURIComponent(String(token || '')).trim();
    if (!normalizedToken) {
      setError('Invalid QR code');
      return;
    }
    try {
      const res = await fetch(`/api/public/qr/${encodeURIComponent(normalizedToken)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status >= 500) {
          setLoadError(data.error || 'Temporary server error while resolving QR code.');
          return;
        }
        setError(data.error || 'Invalid QR code');
        return;
      }
      const qs = new URLSearchParams({
        branchId: String(data.branchId),
        qrToken: normalizedToken,
        orderType: String(data.orderType),
        label: String(data.label),
      });
      if (typeof window !== 'undefined') {
        const currentParams = new URLSearchParams(window.location.search);
        for (const key of ['gatewayRef', 'trxref', 'reference', 'orderId']) {
          const val = currentParams.get(key);
          if (val) qs.set(key, val);
        }
      }
      router.replace(`/b/${data.businessSlug}?${qs.toString()}`);
    } catch {
      setLoadError('Unable to reach the server to resolve this QR code. Please check your connection and retry.');
    }
  }, [router, token]);

  useEffect(() => {
    load();
  }, [load, retryCount]);

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-6 text-center">
      {loadError ? (
        <div className="space-y-4 max-w-sm">
          <div className="text-lg font-bold text-amber-400">Connection Issue</div>
          <p className="text-xs text-[var(--text-secondary)]">{loadError}</p>
          <button
            type="button"
            onClick={() => setRetryCount((c) => c + 1)}
            className="rounded-xl bg-sky-600 text-white px-4 py-2 text-xs font-semibold"
          >
            Retry QR Scan
          </button>
        </div>
      ) : error ? (
        <div className="space-y-3">
          <div className="text-lg font-bold text-rose-400">{error}</div>
          <Link href="/explore" className="text-sm text-sky-400 underline">
            Browse Venues
          </Link>
        </div>
      ) : (
        <div className="space-y-4 flex flex-col items-center">
          <BrandLogo variant="compact" size="md" subtitle="Loading venue QR menu..." />
          <div className="text-xs text-[var(--text-secondary)]">Preparing menu &amp; table ordering...</div>
        </div>
      )}
    </div>
  );
}
