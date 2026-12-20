'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Laptop, LogOut, ShieldAlert, Smartphone } from 'lucide-react';

interface DeviceSessionRow {
  id: string;
  deviceInfo: string;
  ipAddress: string;
  createdAt: string;
  expiresAt?: string;
  isCurrent: boolean;
  fullName?: string;
  email?: string;
  role?: string;
}

export function DeviceSessionsPanel({ showTeamSessions = false }: { showTeamSessions?: boolean }) {
  const [mySessions, setMySessions] = useState<DeviceSessionRow[]>([]);
  const [teamSessions, setTeamSessions] = useState<DeviceSessionRow[]>([]);
  const [msg, setMsg] = useState('');
  const [loading, setLoading] = useState(false);

  const loadSessions = useCallback(async () => {
    try {
      const res = await fetch('/api/auth/sessions');
      if (res.ok) {
        const json = await res.json();
        setMySessions(json.mySessions || []);
        setTeamSessions(json.teamSessions || []);
      }
    } catch {
      // offline skip
    }
  }, []);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  const revokeSession = async (sessionId: string) => {
    setLoading(true);
    try {
      const res = await fetch('/api/auth/sessions', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      if (res.ok) {
        setMsg('Device session revoked immediately.');
        await loadSessions();
      }
    } finally {
      setLoading(false);
    }
  };

  const revokeAllOthers = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/auth/sessions', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revokeAllOthers: true }),
      });
      if (res.ok) {
        setMsg('Signed out all other devices.');
        await loadSessions();
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-sky-400" />
            Active Devices & Remote Session Security
          </h3>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Revoke lost, stolen, or unattended phones, tablets, or laptops remotely at any time.
          </p>
        </div>
        {mySessions.length > 1 && (
          <button
            type="button"
            disabled={loading}
            onClick={revokeAllOthers}
            className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 text-rose-400 hover:bg-rose-500/10 px-3 py-1.5 font-semibold"
          >
            <LogOut className="w-3.5 h-3.5" /> Sign Out Other Devices
          </button>
        )}
      </div>

      {msg && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-emerald-300">
          {msg}
        </div>
      )}

      <div className="space-y-2">
        <div className="font-semibold text-[var(--text-secondary)]">My Signed-In Devices ({mySessions.length})</div>
        {mySessions.map((s) => (
          <div
            key={s.id}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 flex flex-wrap items-center justify-between gap-2"
          >
            <div className="min-w-0 flex items-center gap-2.5">
              {/android|iphone|ipad|mobile/i.test(s.deviceInfo) ? (
                <Smartphone className="w-4 h-4 text-sky-400 shrink-0" />
              ) : (
                <Laptop className="w-4 h-4 text-sky-400 shrink-0" />
              )}
              <div className="min-w-0">
                <div className="font-medium truncate max-w-[240px] sm:max-w-md">
                  {s.deviceInfo || 'Unknown Device'}{' '}
                  {s.isCurrent && (
                    <span className="ml-1 px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 text-[10px] font-bold">
                      This Device
                    </span>
                  )}
                </div>
                <div className="text-[10px] text-[var(--text-secondary)]">
                  IP: {s.ipAddress} • Signed in: {new Date(s.createdAt).toLocaleString()}
                </div>
              </div>
            </div>
            {!s.isCurrent && (
              <button
                type="button"
                disabled={loading}
                onClick={() => revokeSession(s.id)}
                className="px-2.5 py-1.5 rounded-lg border border-rose-500/40 text-rose-400 hover:bg-rose-500/10 font-semibold"
              >
                Revoke Device
              </button>
            )}
          </div>
        ))}
      </div>

      {showTeamSessions && teamSessions.length > 0 && (
        <div className="space-y-2 pt-3 border-t border-[var(--border-subtle)]">
          <div className="font-semibold text-[var(--text-secondary)] flex items-center gap-1.5">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
            Business Staff Device Sessions ({teamSessions.length})
          </div>
          <div className="space-y-2 max-h-72 overflow-y-auto">
            {teamSessions.map((ts) => (
              <div
                key={ts.id}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 flex flex-wrap items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="font-semibold">
                    {ts.fullName} <span className="uppercase text-[10px] text-sky-400">({ts.role})</span>
                  </div>
                  <div className="text-[10px] text-[var(--text-secondary)] truncate max-w-[260px] sm:max-w-lg">
                    {ts.deviceInfo} • IP: {ts.ipAddress} • {new Date(ts.createdAt).toLocaleString()}
                  </div>
                </div>
                {!ts.isCurrent && (
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => revokeSession(ts.id)}
                    className="px-2.5 py-1.5 rounded-lg border border-rose-500/40 text-rose-400 hover:bg-rose-500/10 font-semibold"
                  >
                    Revoke Access
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
