'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { CloudOff, RefreshCw, ShieldCheck, Smartphone, Wifi } from 'lucide-react';
import { listQueuedOfflineTxs, QueuedOfflineTx, syncPendingOfflineTxs } from '@/lib/offline/idb';
import { BrandLogo } from '@/components/ui/BrandLogo';

export default function OfflineFallbackPage() {
  const [isOnline, setIsOnline] = useState(false);
  const [queue, setQueue] = useState<QueuedOfflineTx[]>([]);
  const [syncMsg, setSyncMsg] = useState('');
  const [syncing, setSyncing] = useState(false);

  const loadState = async () => {
    setIsOnline(typeof navigator !== 'undefined' ? navigator.onLine : false);
    const items = await listQueuedOfflineTxs();
    setQueue(items);
  };

  useEffect(() => {
    loadState();
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const handleSync = async () => {
    if (!navigator.onLine) return;
    setSyncing(true);
    try {
      const res = await syncPendingOfflineTxs();
      await loadState();
      setSyncMsg(
        `Sync complete: ${res.synced} committed, ${res.conflicts} conflict(s), ${res.failed} failed.`
      );
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] px-4 py-8 flex items-center justify-center">
      <div className="w-full max-w-lg rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 sm:p-8 space-y-6">
        <div className="flex justify-center">
          <BrandLogo variant="full" size="sm" />
        </div>
        <div className="flex items-start gap-3">
          <div className={`p-3 rounded-2xl ${isOnline ? 'bg-emerald-500/15 text-emerald-400' : 'bg-amber-500/15 text-amber-400'}`}>
            {isOnline ? <Wifi className="w-6 h-6" /> : <CloudOff className="w-6 h-6" />}
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight">
              {isOnline ? 'Connection Restored' : 'Offline Operations Mode'}
            </h1>
            <p className="text-xs text-[var(--text-secondary)] mt-1">
              {isOnline
                ? 'Your internet connection is back. Synchronize any queued records and return to your portal.'
                : 'No internet connection detected. Cached staff workspaces and your encrypted IndexedDB queue remain available for authorized staff.'}
            </p>
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-4 space-y-2 text-xs">
          <div className="flex items-center justify-between font-semibold">
            <span className="flex items-center gap-1.5">
              <Smartphone className="w-4 h-4 text-sky-400" /> Pending Local Records
            </span>
            <span className="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-400 font-bold">
              {queue.length}
            </span>
          </div>
          {queue.length === 0 ? (
            <p className="text-[var(--text-secondary)]">No unsynchronized offline records on this device.</p>
          ) : (
            <div className="space-y-1.5 max-h-44 overflow-y-auto">
              {queue.map((q) => (
                <div key={q.clientTxId} className="rounded-xl bg-[var(--bg-surface)] px-3 py-2 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium truncate">{q.label}</div>
                    <div className="text-[10px] text-[var(--text-secondary)]">
                      {q.status.toUpperCase()} • {new Date(q.createdAt).toLocaleString()}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {syncMsg && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-300">
            {syncMsg}
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
          {isOnline && (
            <button
              type="button"
              disabled={syncing}
              onClick={handleSync}
              className="sm:col-span-2 inline-flex items-center justify-center gap-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-3 font-semibold"
            >
              <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
              <span>{syncing ? 'Synchronizing...' : 'Sync Pending Queue Now'}</span>
            </button>
          )}
          <Link
            href="/staff"
            className="inline-flex items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] py-2.5 font-semibold"
          >
            Open Staff Workspace
          </Link>
          <Link
            href="/manager"
            className="inline-flex items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] py-2.5 font-semibold"
          >
            Open CEO / Manager Portal
          </Link>
        </div>

        <div className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1.5 pt-2 border-t border-[var(--border-subtle)]">
          <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>Offline payment entries and stock changes are strictly verified by the server on sync using idempotency keys.</span>
        </div>
      </div>
    </div>
  );
}
