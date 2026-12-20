'use client';

import React, { useEffect, useState } from 'react';
import { Download, Smartphone, X } from 'lucide-react';
import { syncPendingOfflineTxs } from '@/lib/offline/idb';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export function PwaRegistrar() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [showIosTip, setShowIosTip] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (sessionStorage.getItem('hos_pwa_dismissed') === '1') {
      setDismissed(true);
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .catch(() => undefined);

      const handleSwMessage = (event: MessageEvent) => {
        if (event.data?.type === 'HOS_BG_SYNC' && navigator.onLine) {
          syncPendingOfflineTxs()
            .then(() => {
              window.dispatchEvent(new Event('hos-offline-queue-updated'));
            })
            .catch(() => undefined);
        }
      };
      navigator.serviceWorker.addEventListener('message', handleSwMessage);

      const onBeforeInstall = (e: Event) => {
        e.preventDefault();
        setDeferredPrompt(e as BeforeInstallPromptEvent);
      };
      window.addEventListener('beforeinstallprompt', onBeforeInstall);

      // Detect iOS Safari not running in standalone mode
      const ua = navigator.userAgent || '';
      const isIos = /iPhone|iPad|iPod/i.test(ua);
      const isStandalone =
        window.matchMedia('(display-mode: standalone)').matches ||
        Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
      if (isIos && !isStandalone) {
        setShowIosTip(true);
      }

      return () => {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
        window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      };
    }
  }, []);

  if (dismissed || (!deferredPrompt && !showIosTip)) return null;

  const dismiss = () => {
    setDismissed(true);
    try {
      sessionStorage.setItem('hos_pwa_dismissed', '1');
    } catch {
      // ignore storage failure
    }
  };

  return (
    <div className="no-print fixed bottom-20 lg:bottom-4 left-3 right-3 sm:left-auto sm:right-4 sm:max-w-sm z-40 rounded-2xl border border-sky-500/40 bg-slate-900/95 text-slate-100 p-3 shadow-2xl backdrop-blur-md flex items-center justify-between gap-3 text-xs">
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="w-9 h-9 rounded-xl bg-sky-500/20 text-sky-400 flex items-center justify-center shrink-0">
          <Smartphone className="w-4 h-4" />
        </div>
        <div className="min-w-0">
          <div className="font-bold truncate">Install HOSPITALITY OS</div>
          <div className="text-[11px] text-slate-300 leading-tight">
            {deferredPrompt
              ? 'Add to your phone or computer for fast offline-ready access.'
              : 'On iPhone/iPad: tap Share then "Add to Home Screen".'}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {deferredPrompt && (
          <button
            type="button"
            onClick={async () => {
              await deferredPrompt.prompt();
              const choice = await deferredPrompt.userChoice;
              if (choice.outcome === 'accepted') setDeferredPrompt(null);
              dismiss();
            }}
            className="inline-flex items-center gap-1 rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-3 py-1.5 font-semibold"
          >
            <Download className="w-3.5 h-3.5" /> Install
          </button>
        )}
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss install banner"
          className="p-1.5 rounded-lg text-slate-400 hover:text-white"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
