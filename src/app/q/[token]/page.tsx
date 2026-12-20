'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { BrandLogo } from '@/components/ui/BrandLogo';

export default function QrScanRedirectPage() {
  const { token } = useParams<{ token: string }>();
  const router = useRouter();
  const [error, setError] = useState('');

  useEffect(() => {
    fetch(`/api/public/qr/${encodeURIComponent(token)}`)
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) {
          setError(data.error || 'Invalid QR code');
          return;
        }
        const qs = new URLSearchParams({
          branchId: String(data.branchId),
          qrToken: token,
          orderType: String(data.orderType),
          label: String(data.label),
        });
        router.replace(`/b/${data.businessSlug}?${qs.toString()}`);
      })
      .catch(() => setError('Unable to resolve QR code right now.'));
  }, [router, token]);

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-6 text-center">
      {error ? (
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
