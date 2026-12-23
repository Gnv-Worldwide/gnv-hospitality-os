'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Clock, LogOut, ShieldCheck } from 'lucide-react';
import {
  clearStoredSessionActivity,
  EXPLICIT_LOGOUT_STORAGE_KEY,
  getActivityStorageKey,
  INACTIVITY_USER_EVENTS,
  type InactivityStateSnapshot,
  SessionInactivityController,
} from '@/lib/auth/inactivity-session';
import type { ClientSessionPolicy } from '@/lib/auth/session-config';

export function SessionInactivityGuard({
  userId,
  policy,
  onSignOut,
}: {
  userId?: string | null;
  policy?: ClientSessionPolicy | null;
  onSignOut: (reason: 'inactivity' | 'manual') => Promise<void> | void;
}) {
  const enabled = Boolean(policy?.enforceInactivity && userId);
  const [snap, setSnap] = useState<InactivityStateSnapshot>({
    warningVisible: false,
    secondsRemaining: 300,
    lastActivityAt: Date.now(),
    timedOut: false,
  });

  const controllerRef = useRef<SessionInactivityController | null>(null);
  const onSignOutRef = useRef(onSignOut);
  onSignOutRef.current = onSignOut;

  useEffect(() => {
    if (!enabled || !userId || !policy) {
      return;
    }

    const parsedExp = policy.expiresAt ? Date.parse(policy.expiresAt) : NaN;
    let disposed = false;

    const refreshServerSession = async () => {
      try {
        const res = await fetch('/api/auth/refresh', {
          method: 'POST',
          cache: 'no-store',
        });
        if (res.status === 401 && !disposed) {
          controllerRef.current?.stop();
          clearStoredSessionActivity(userId);
          await onSignOutRef.current('inactivity');
        }
      } catch {
        // Handle temporary network interruption gracefully without false logout
      }
    };

    const ctrl = new SessionInactivityController({
      userId,
      timeoutMs: policy.inactivityTimeoutMs,
      warningBeforeLogoutMs: policy.warningBeforeLogoutMs,
      refreshThrottleMs: policy.refreshThrottleMs,
      serverExpiresAtMs: Number.isFinite(parsedExp) ? parsedExp : null,
      storage: typeof window !== 'undefined' ? window.localStorage : null,
      onStateChange: (next) => {
        if (!disposed) {
          setSnap(next);
        }
      },
      onRefreshSession: refreshServerSession,
      onTimeout: async () => {
        if (!disposed) {
          clearStoredSessionActivity(userId);
          await onSignOutRef.current('inactivity');
        }
      },
    });

    controllerRef.current = ctrl;
    ctrl.start();

    const handleUserActivity = () => {
      ctrl.recordUserActivity();
    };

    const activityKey = getActivityStorageKey(userId);
    const handleStorage = (ev: StorageEvent) => {
      if (ev.key === EXPLICIT_LOGOUT_STORAGE_KEY && ev.newValue) {
        ctrl.stop();
        void onSignOutRef.current('manual');
        return;
      }
      if (ev.key === activityKey && ev.newValue) {
        const parsed = Number(ev.newValue);
        if (Number.isFinite(parsed)) {
          ctrl.syncExternalActivity(parsed);
        }
      }
    };

    const handleOnline = () => {
      void refreshServerSession();
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        ctrl.evaluate();
      }
    };

    for (const evtName of INACTIVITY_USER_EVENTS) {
      window.addEventListener(evtName, handleUserActivity, { passive: true });
    }
    window.addEventListener('storage', handleStorage);
    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      disposed = true;
      ctrl.stop();
      controllerRef.current = null;
      for (const evtName of INACTIVITY_USER_EVENTS) {
        window.removeEventListener(evtName, handleUserActivity);
      }
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [
    enabled,
    userId,
    policy?.enforceInactivity,
    policy?.inactivityTimeoutMs,
    policy?.warningBeforeLogoutMs,
    policy?.refreshThrottleMs,
    policy?.expiresAt,
  ]);

  if (!enabled || !snap.warningVisible) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="inactivity-warning-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
    >
      <div className="w-full max-w-md rounded-2xl border border-amber-500/50 bg-[var(--bg-surface)] p-6 shadow-2xl space-y-4">
        <div className="flex items-start gap-3">
          <div className="rounded-xl bg-amber-500/15 border border-amber-500/30 p-2.5 text-amber-400 shrink-0">
            <Clock className="w-5 h-5" />
          </div>
          <div className="space-y-1">
            <h2 id="inactivity-warning-title" className="text-base font-bold text-[var(--text-primary)]">
              Session Inactivity Warning
            </h2>
            <p className="text-xs text-[var(--text-secondary)]">
              You have been inactive. For security, you will be automatically signed out in{' '}
              <span className="font-bold text-amber-400">{snap.secondsRemaining}s</span>.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={() => {
              controllerRef.current?.stop();
              clearStoredSessionActivity(userId);
              void onSignOutRef.current('manual');
            }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:text-rose-400 hover:border-rose-500/40 transition"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out Now</span>
          </button>
          <button
            type="button"
            onClick={() => {
              void controllerRef.current?.stayLoggedIn();
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 px-4 py-2 text-xs font-semibold text-white transition"
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Remain Logged In</span>
          </button>
        </div>
      </div>
    </div>
  );
}
