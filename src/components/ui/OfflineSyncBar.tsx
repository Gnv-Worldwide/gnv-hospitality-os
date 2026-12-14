'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { CloudOff, RefreshCw, Wifi, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { listQueuedOfflineTxs, QueuedOfflineTx, removeQueuedOfflineTx, syncPendingOfflineTxs } from '@/lib/offline/idb';

export function OfflineSyncBar({ onSynced }: { onSynced?: () => void }) {
  const [isOnline, setIsOnline] = useState(true);
  const [queue, setQueue] = useState<QueuedOfflineTx[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [showDrawer, setShowDrawer] = useState(false);

  const refreshQueue = useCallback(async () => {
    const items = await listQueuedOfflineTxs();
    setQueue(items);
  }, []);

  const triggerSync = useCallback(async () => {
    if (!navigator.onLine) return;
    setSyncing(true);
    try {
      const res = await syncPendingOfflineTxs();
      await refreshQueue();
      if (res.synced > 0) {
        setStatusMessage(`Synced ${res.synced} offline transaction(s) cleanly.`);
        onSynced?.();
      } else if (res.conflicts > 0 || res.failed > 0) {
        setStatusMessage(`${res.conflicts} conflict(s), ${res.failed} failed — open Sync Queue to review.`);
      }
    } finally {
      setSyncing(false);
    }
  }, [onSynced, refreshQueue]);

  useEffect(() => {
    setIsOnline(typeof navigator !== 'undefined' ? navigator.onLine : true);
    refreshQueue();

    const handleOnline = () => {
      setIsOnline(true);
      triggerSync();
    };
    const handleOffline = () => {
      setIsOnline(false);
    };
    const handleQueueUpdated = () => {
      refreshQueue();
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('hos-offline-queue-updated', handleQueueUpdated);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('hos-offline-queue-updated', handleQueueUpdated);
    };
  }, [refreshQueue, triggerSync]);

  const conflictCount = queue.filter((q) => q.status === 'conflict' || q.status === 'rejected').length;

  return (
    <>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setShowDrawer((s) => !s)}
          className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium border transition ${
            !isOnline
              ? 'bg-amber-500/15 text-amber-400 border-amber-500/40'
              : conflictCount > 0
              ? 'bg-rose-500/15 text-rose-400 border-rose-500/40'
              : queue.length > 0
              ? 'bg-sky-500/15 text-sky-400 border-sky-500/40'
              : 'bg-emerald-500/10 text-emerald-500 border-emerald-500/30'
          }`}
        >
          {isOnline ? <Wifi className="w-3.5 h-3.5" /> : <CloudOff className="w-3.5 h-3.5" />}
          <span>{isOnline ? 'Online' : 'Offline Mode'}</span>
          {queue.length > 0 && (
            <span className="ml-1 rounded-full bg-slate-900/60 px-1.5 py-0.5 text-[10px]">
              {queue.length} queued
            </span>
          )}
        </button>

        {isOnline && queue.length > 0 && (
          <button
            type="button"
            disabled={syncing}
            onClick={triggerSync}
            className="inline-flex items-center gap-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white px-2.5 py-1 text-xs font-medium disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Syncing...' : 'Sync Now'}</span>
          </button>
        )}
      </div>

      {statusMessage && (
        <div className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 text-slate-100 px-4 py-2.5 text-xs shadow-xl">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{statusMessage}</span>
          <button type="button" onClick={() => setStatusMessage(null)} className="ml-2 text-slate-400 hover:text-white">
            Dismiss
          </button>
        </div>
      )}

      {showDrawer && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-xs" onClick={() => setShowDrawer(false)}>
          <div
            className="w-full max-w-md h-full bg-[var(--bg-surface)] border-l border-[var(--border-subtle)] p-5 overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-base font-semibold">Offline & Synchronization Queue</h3>
                <p className="text-xs text-[var(--text-secondary)]">
                  IndexedDB local store • Idempotent server verification
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowDrawer(false)}
                className="text-xs px-2.5 py-1 rounded-lg border border-[var(--border-subtle)]"
              >
                Close
              </button>
            </div>

            {queue.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-sm text-[var(--text-secondary)]">
                All local transactions are synchronized with the central server.
              </div>
            ) : (
              <div className="space-y-3">
                {queue.map((item) => (
                  <div key={item.clientTxId} className="rounded-xl border border-[var(--border-subtle)] p-3 text-xs space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold">{item.label}</span>
                      <span
                        className={`px-2 py-0.5 rounded-full font-medium ${
                          item.status === 'conflict' || item.status === 'rejected'
                            ? 'bg-rose-500/15 text-rose-400'
                            : 'bg-amber-500/15 text-amber-400'
                        }`}
                      >
                        {item.status.toUpperCase()}
                      </span>
                    </div>
                    <div className="text-[var(--text-secondary)]">
                      Recorded: {new Date(item.createdAt).toLocaleString()} • By: {item.employeeName}
                    </div>
                    <div className="font-mono text-[10px] text-[var(--text-secondary)]">ID: {item.clientTxId}</div>
                    {item.errorMessage && (
                      <div className="flex items-start gap-1.5 text-rose-400 bg-rose-500/10 p-2 rounded-lg">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{item.errorMessage}</span>
                      </div>
                    )}
                    {(item.status === 'conflict' || item.status === 'rejected') && (
                      <button
                        type="button"
                        onClick={async () => {
                          await removeQueuedOfflineTx(item.clientTxId);
                          refreshQueue();
                        }}
                        className="text-rose-400 hover:underline text-[11px]"
                      >
                        Discard conflicted local item
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
