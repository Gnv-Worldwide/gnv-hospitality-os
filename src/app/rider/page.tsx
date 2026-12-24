'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  Bike,
  CheckCircle2,
  ClipboardCheck,
  DollarSign,
  ExternalLink,
  History,
  MapPin,
  Navigation,
  Phone,
  Power,
  RefreshCw,
  ShieldAlert,
  X,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { BrandLoadingScreen } from '@/components/ui/BrandLoadingScreen';
import { subscribeRealtimeChannels } from '@/lib/events/realtime-client';
import { checkClientAuthMe, confirmSessionStillAuthenticated } from '@/lib/auth/client-session';
import { resolveAuthorizedPortalPath, type ClientSessionPolicy } from '@/lib/auth/session-config';
import { formatMoney } from '@/lib/utils/format';

interface RiderWorkspaceData {
  session: {
    userId: string;
    fullName: string;
    email: string;
    riderId: string;
    riderType: 'business_owned' | 'external_pool';
    businessId: string | null;
  };
  rider: {
    id: string;
    rider_ref: string;
    rider_type: 'business_owned' | 'external_pool';
    full_name: string;
    phone: string;
    vehicle_type: string;
    vehicle_plate: string;
    account_status: string;
    availability_status: 'offline' | 'available' | 'busy';
    rating_avg: number;
    completed_deliveries: number;
    business_name?: string;
    branch_name?: string;
    allow_rider_decline?: number;
  };
  activeDeliveries: Array<Record<string, unknown>>;
  completedDeliveries: Array<Record<string, unknown>>;
  cashSummary: {
    total_expected: number;
    total_collected: number;
    total_remitted: number;
    total_payouts: number;
  };
}

export default function RiderPortalPage() {
  const router = useRouter();
  const [data, setData] = useState<RiderWorkspaceData | null>(null);
  const [sessionUserId, setSessionUserId] = useState<string | null>(null);
  const [sessionPolicy, setSessionPolicy] = useState<ClientSessionPolicy | null>(null);
  const [activeTab, setActiveTab] = useState('active');
  const [gpsConsent, setGpsConsent] = useState(false);
  const [gpsStatus, setGpsStatus] = useState('Location tracking paused until you grant permission for active deliveries.');
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [cashModal, setCashModal] = useState<{ deliveryId: string; deliveryRef: string; expected: number; currency: string } | null>(null);
  const [cashInput, setCashInput] = useState('');
  const [issueModal, setIssueModal] = useState<{ deliveryId: string; deliveryRef: string } | null>(null);
  const [issueForm, setIssueForm] = useState({ issueType: 'customer_unavailable', severity: 'medium', description: '' });
  const [declineModal, setDeclineModal] = useState<{ deliveryId: string; deliveryRef: string } | null>(null);
  const [declineReason, setDeclineReason] = useState('');

  const lastGpsSentRef = useRef<number>(0);

  const loadWorkspace = useCallback(async () => {
    try {
      const authCheck = await checkClientAuthMe();
      if (authCheck.status === 'unauthenticated') {
        router.push('/login?next=/rider');
        return;
      }
      if (authCheck.status === 'transient_error') {
        return;
      }
      if (authCheck.user.mustChangePassword) {
        router.replace('/change-password');
        return;
      }
      if (authCheck.user.role !== 'rider' && !authCheck.user.riderId) {
        router.replace(resolveAuthorizedPortalPath(authCheck.user));
        return;
      }
      setSessionUserId(String(authCheck.user.userId || authCheck.user.id || ''));
      if (authCheck.sessionPolicy) {
        setSessionPolicy(authCheck.sessionPolicy);
      }

      const res = await fetch('/api/rider/workspace', { cache: 'no-store' });
      if (res.status === 401) {
        const verified = await confirmSessionStillAuthenticated();
        if (verified === 'invalid') {
          router.push('/login?next=/rider');
        }
        return;
      }
      if (res.status === 403) {
        setError('Your rider account does not have permission to access this workspace.');
        return;
      }
      if (!res.ok) return;
      const json = (await res.json()) as RiderWorkspaceData;
      setData(json);
    } catch {
      // Offline / transient network tolerance
    }
  }, [router]);

  const hasRiderData = Boolean(data);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  useEffect(() => {
    if (!hasRiderData) return;
    let rtOpen = false;
    const unsub = subscribeRealtimeChannels({
      onConnectionChange: (ok) => {
        rtOpen = ok;
      },
      onEvent: () => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          loadWorkspace();
        }
      },
    });
    const timer = setInterval(() => {
      if (!rtOpen && typeof document !== 'undefined' && document.visibilityState === 'visible') {
        loadWorkspace();
      }
    }, 20_000);
    return () => {
      unsub();
      clearInterval(timer);
    };
  }, [hasRiderData, loadWorkspace]);

  // Active-delivery-only browser GPS tracking with explicit consent
  useEffect(() => {
    if (!gpsConsent || !data) return;
    const trackable = data.activeDeliveries.find((d) =>
      ['accepted_by_rider', 'arrived_at_pickup', 'picked_up', 'on_the_way', 'arrived_at_destination'].includes(
        String(d.status)
      )
    );
    if (!trackable) {
      setGpsStatus('No active in-transit delivery right now. GPS sharing stays off.');
      return;
    }
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setGpsStatus('Geolocation is unavailable on this browser.');
      return;
    }

    setGpsStatus(`Sharing live GPS for ${String(trackable.delivery_ref)} (keep app awake while riding)...`);
    const watchId = navigator.geolocation.watchPosition(
      async (pos) => {
        const now = Date.now();
        if (now - lastGpsSentRef.current < 10_000) return;
        lastGpsSentRef.current = now;
        try {
          const res = await fetch(`/api/rider/deliveries/${String(trackable.id)}/location`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracyM: pos.coords.accuracy,
              heading: pos.coords.heading || 0,
              speedMps: pos.coords.speed || 0,
            }),
          });
          if (res.ok) {
            setGpsStatus(
              `Live GPS active (${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)}) at ${new Date().toLocaleTimeString()}`
            );
          }
        } catch {
          setGpsStatus('Signal temporarily unavailable — will resume when back online.');
        }
      },
      (geoErr) => {
        setGpsStatus(`GPS paused: ${geoErr.message}`);
      },
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 15_000 }
    );

    return () => {
      navigator.geolocation.clearWatch(watchId);
    };
  }, [gpsConsent, data]);

  if (!data) {
    return (
      <BrandLoadingScreen
        label="Loading Rider Dispatch Console..."
        sublabel="HOSPITALITY OS • Active GPS & Delivery Operations"
      />
    );
  }

  const { rider, activeDeliveries, completedDeliveries, cashSummary } = data;
  const isOnline = rider.availability_status !== 'offline';

  const toggleAvailability = async () => {
    setError('');
    const next = isOnline ? 'offline' : 'available';
    const res = await fetch('/api/rider/workspace', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ availabilityStatus: next }),
    });
    const json = await res.json();
    if (!res.ok) {
      setError(json.error || 'Could not update availability');
      return;
    }
    setFeedback(`You are now ${next.toUpperCase()}.`);
    loadWorkspace();
  };

  const respondAssignment = async (deliveryId: string, decision: 'accept' | 'decline', reason?: string) => {
    setError('');
    const res = await fetch(`/api/rider/deliveries/${deliveryId}/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, reason }),
    });
    const json = await res.json();
    if (!res.ok) {
      setError(json.error || 'Could not submit response');
      return;
    }
    setFeedback(decision === 'accept' ? 'Assignment accepted! Live delivery active.' : 'Assignment declined.');
    if (decision === 'accept' && !gpsConsent) setGpsConsent(true);
    loadWorkspace();
  };

  const advanceDelivery = async (deliveryId: string, status: string, cashCollected?: number) => {
    setError('');
    const res = await fetch(`/api/rider/deliveries/${deliveryId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, cashCollected }),
    });
    const json = await res.json();
    if (!res.ok) {
      setError(json.error || 'Failed to update delivery status');
      return;
    }
    setFeedback(`Delivery status updated to ${status.replace(/_/g, ' ').toUpperCase()}.`);
    loadWorkspace();
  };

  const NEXT_STAGE_MAP: Record<string, { next: string; label: string }> = {
    accepted_by_rider: { next: 'arrived_at_pickup', label: 'Arrived at Pickup' },
    arrived_at_pickup: { next: 'picked_up', label: 'Picked Up Order' },
    picked_up: { next: 'on_the_way', label: 'On the Way to Customer' },
    on_the_way: { next: 'arrived_at_destination', label: 'Arrived at Destination' },
    arrived_at_destination: { next: 'delivered', label: 'Mark Delivered' },
  };

  const navItems: NavItem[] = [
    { id: 'active', label: 'Active Trips', icon: <Bike className="w-4 h-4" />, badge: activeDeliveries.length },
    { id: 'history', label: 'Completed', icon: <History className="w-4 h-4" /> },
    { id: 'cash', label: 'Cash & Payouts', icon: <DollarSign className="w-4 h-4" /> },
  ];

  return (
    <PortalShell
      portalTitle={`Rider Console — ${rider.full_name}`}
      subtitle={`${rider.rider_type === 'external_pool' ? 'GNV Shared Pool Rider' : rider.business_name || 'In-House Rider'} • ${rider.vehicle_type.toUpperCase()} ${rider.vehicle_plate || ''}`}
      userId={sessionUserId || data.session.userId}
      userName={rider.full_name}
      userRoleLabel={`${rider.rider_ref} • ${rider.completed_deliveries} Completed`}
      sessionPolicy={sessionPolicy}
      logoutRedirectPath="/login"
      navItems={navItems}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
    >
      <div className="space-y-4 pb-20">
        {/* Top Online Switch & GPS Privacy Banner */}
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div
                className={`w-3.5 h-3.5 rounded-full ${
                  rider.availability_status === 'available'
                    ? 'bg-emerald-400 animate-pulse'
                    : rider.availability_status === 'busy'
                      ? 'bg-amber-400'
                      : 'bg-slate-500'
                }`}
              />
              <div>
                <div className="text-sm font-bold uppercase">{rider.availability_status}</div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Rating: {Number(rider.rating_avg || 5).toFixed(1)}★ • Trips: {rider.completed_deliveries}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={toggleAvailability}
                className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-bold text-white transition ${
                  isOnline ? 'bg-rose-600 hover:bg-rose-500' : 'bg-emerald-600 hover:bg-emerald-500'
                }`}
              >
                <Power className="w-4 h-4" /> {isOnline ? 'Go Offline' : 'Go Online'}
              </button>
              <button
                type="button"
                onClick={() => setGpsConsent((g) => !g)}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2.5 text-xs font-semibold ${
                  gpsConsent
                    ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]'
                }`}
              >
                <Navigation className="w-4 h-4" /> {gpsConsent ? 'GPS Sharing On' : 'Enable Trip GPS'}
              </button>
            </div>
          </div>

          <div className="rounded-xl bg-[var(--bg-elevated)] px-3 py-2 text-[11px] text-[var(--text-secondary)] flex items-start gap-2">
            <MapPin className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-medium text-[var(--text-primary)]">{gpsStatus}</div>
              <div>
                Privacy Notice: Live GPS only runs during active deliveries while this browser screen stays open, and stops automatically once delivery is marked Delivered/Completed.
              </div>
            </div>
          </div>
        </div>

        {(feedback || error) && (
          <div
            className={`rounded-xl px-4 py-2.5 text-xs font-medium flex items-center justify-between gap-2 ${
              error
                ? 'bg-rose-500/15 border border-rose-500/40 text-rose-300'
                : 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300'
            }`}
          >
            <span>{error || feedback}</span>
            <button type="button" onClick={() => { setError(''); setFeedback(''); }}>
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* ACTIVE DELIVERIES */}
        {activeTab === 'active' && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold">Assigned &amp; Active Deliveries ({activeDeliveries.length})</h2>
              <button
                type="button"
                onClick={loadWorkspace}
                className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Refresh
              </button>
            </div>

            {activeDeliveries.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-10 text-center text-xs text-[var(--text-secondary)] space-y-2">
                <Bike className="w-8 h-8 mx-auto text-sky-400 opacity-70" />
                <div className="font-semibold text-[var(--text-primary)]">No active deliveries right now</div>
                <p>Ensure your status is ONLINE to receive dispatch assignments from businesses.</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {activeDeliveries.map((del) => {
                  const id = String(del.id);
                  const st = String(del.status);
                  const currency = String(del.currency || 'NGN');
                  const cashExpected = Number(del.cash_expected || 0);
                  const stepAction = NEXT_STAGE_MAP[st];
                  return (
                    <div
                      key={id}
                      className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3.5 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <span className="font-mono font-bold text-sky-400">{String(del.delivery_ref)}</span>{' '}
                          <span className="text-[var(--text-secondary)]">• Order {String(del.order_ref)}</span>
                          <div className="font-bold text-sm mt-0.5">{String(del.business_name)}</div>
                        </div>
                        <span className="px-2.5 py-1 rounded-full bg-amber-500/15 text-amber-300 font-bold uppercase text-[10px]">
                          {st.replace(/_/g, ' ')}
                        </span>
                      </div>

                      <div className="rounded-xl bg-[var(--bg-elevated)] p-3 space-y-2">
                        <div>
                          <span className="text-[10px] uppercase text-[var(--text-secondary)]">Pickup Point:</span>
                          <div className="font-semibold">{String(del.pickup_address || 'Main Kitchen / Counter')}</div>
                        </div>
                        <div>
                          <span className="text-[10px] uppercase text-[var(--text-secondary)]">Customer Dropoff:</span>
                          <div className="font-semibold">{String(del.delivery_address)}</div>
                          <div className="flex flex-wrap items-center gap-3 mt-1">
                            <span className="font-medium text-sky-300">{String(del.customer_name || 'Guest')}</span>
                            {Boolean(del.customer_phone) && (
                              <a
                                href={`tel:${String(del.customer_phone)}`}
                                className="inline-flex items-center gap-1 text-emerald-400 font-semibold hover:underline"
                              >
                                <Phone className="w-3 h-3" /> {String(del.customer_phone)}
                              </a>
                            )}
                          </div>
                        </div>
                        {Boolean(del.delivery_instructions) && (
                          <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 px-2.5 py-1.5 text-amber-200">
                            Note: {String(del.delivery_instructions)}
                          </div>
                        )}
                      </div>

                      {cashExpected > 0 && (
                        <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 flex items-center justify-between">
                          <span className="font-semibold text-emerald-300">Collect Cash on Delivery:</span>
                          <strong className="text-sm tabular-nums text-emerald-400">
                            {formatMoney(cashExpected, currency)}
                          </strong>
                        </div>
                      )}

                      {/* Map Quick Link */}
                      <div className="flex flex-wrap gap-2">
                        <a
                          href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(String(del.delivery_address || ''))}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-3 py-2 font-semibold hover:border-sky-500"
                        >
                          <Navigation className="w-3.5 h-3.5 text-sky-400" /> Navigate Dropoff <ExternalLink className="w-3 h-3" />
                        </a>
                        <button
                          type="button"
                          onClick={() => setIssueModal({ deliveryId: id, deliveryRef: String(del.delivery_ref) })}
                          className="inline-flex items-center gap-1 rounded-xl border border-amber-500/40 text-amber-300 px-3 py-2 font-semibold"
                        >
                          <AlertTriangle className="w-3.5 h-3.5" /> Report Issue
                        </button>
                      </div>

                      {/* Primary Action Buttons (Touch-Friendly) */}
                      {st === 'rider_assigned' && (
                        <div className="grid grid-cols-2 gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => respondAssignment(id, 'accept')}
                            className="rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-3 font-bold text-xs"
                          >
                            ACCEPT DELIVERY
                          </button>
                          {Number(del.allow_rider_decline ?? 1) === 1 && (
                            <button
                              type="button"
                              onClick={() => {
                                setDeclineModal({ deliveryId: id, deliveryRef: String(del.delivery_ref) });
                                setDeclineReason('');
                              }}
                              className="rounded-xl border border-rose-500/40 text-rose-300 py-3 font-bold text-xs"
                            >
                              DECLINE
                            </button>
                          )}
                        </div>
                      )}

                      {stepAction && (
                        <button
                          type="button"
                          onClick={() => {
                            if (stepAction.next === 'delivered' && cashExpected > 0) {
                              setCashInput(String(cashExpected));
                              setCashModal({
                                deliveryId: id,
                                deliveryRef: String(del.delivery_ref),
                                expected: cashExpected,
                                currency,
                              });
                            } else {
                              advanceDelivery(id, stepAction.next);
                            }
                          }}
                          className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-3 font-bold text-sm shadow"
                        >
                          {stepAction.label} →
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* COMPLETED HISTORY (PRIVACY MASKED) */}
        {activeTab === 'history' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-bold flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400" /> Completed Deliveries (Customer Contacts Protected)
              </h2>
              <span className="text-[11px] text-[var(--text-secondary)]">
                Phone numbers &amp; full addresses are masked once trips end.
              </span>
            </div>
            <div className="space-y-2">
              {completedDeliveries.map((del) => (
                <div
                  key={String(del.id)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3 flex flex-wrap items-center justify-between gap-2"
                >
                  <div>
                    <span className="font-mono font-bold text-sky-400">{String(del.delivery_ref)}</span> •{' '}
                    <strong>{String(del.business_name)}</strong>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {String(del.delivery_address)} • Phone: {String(del.customer_phone || '[Masked]')}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-bold uppercase text-emerald-400">{String(del.status)}</div>
                    {Number(del.cash_collected || 0) > 0 && (
                      <div className="text-[11px] tabular-nums">
                        COD: {formatMoney(Number(del.cash_collected), String(del.currency || 'NGN'))} ({String(del.cash_reconciliation_status)})
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {completedDeliveries.length === 0 && (
                <div className="text-center py-6 text-[var(--text-secondary)]">No completed deliveries yet.</div>
              )}
            </div>
          </div>
        )}

        {/* CASH & PAYOUT SUMMARY */}
        {activeTab === 'cash' && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[var(--text-secondary)]">Expected COD Cash</div>
              <div className="text-xl font-bold tabular-nums mt-1">{formatMoney(Number(cashSummary.total_expected || 0), 'NGN')}</div>
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[var(--text-secondary)]">Cash Collected</div>
              <div className="text-xl font-bold tabular-nums mt-1 text-amber-400">{formatMoney(Number(cashSummary.total_collected || 0), 'NGN')}</div>
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[var(--text-secondary)]">Remitted to Accountant</div>
              <div className="text-xl font-bold tabular-nums mt-1 text-emerald-400">{formatMoney(Number(cashSummary.total_remitted || 0), 'NGN')}</div>
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[var(--text-secondary)]">Outstanding Balance</div>
              <div className="text-xl font-bold tabular-nums mt-1 text-rose-400">
                {formatMoney(Math.max(0, Number(cashSummary.total_collected || 0) - Number(cashSummary.total_remitted || 0)), 'NGN')}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* COD Cash Confirmation Modal */}
      {cashModal && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await advanceDelivery(cashModal.deliveryId, 'delivered', Number(cashInput || 0));
              setCashModal(null);
            }}
            className="w-full max-w-sm rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs"
          >
            <h3 className="text-sm font-bold flex items-center gap-2">
              <ClipboardCheck className="w-4 h-4 text-emerald-400" /> Confirm Cash &amp; Complete {cashModal.deliveryRef}
            </h3>
            <p className="text-[var(--text-secondary)]">
              Expected cash to collect from customer: <strong>{formatMoney(cashModal.expected, cashModal.currency)}</strong>
            </p>
            <input
              type="number"
              min="0"
              step="0.01"
              required
              value={cashInput}
              onChange={(e) => setCashInput(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 text-sm font-bold tabular-nums"
            />
            <div className="flex gap-2">
              <button type="button" onClick={() => setCashModal(null)} className="flex-1 rounded-xl border border-[var(--border-subtle)] py-2.5">
                Cancel
              </button>
              <button type="submit" className="flex-1 rounded-xl bg-emerald-600 text-white py-2.5 font-bold">
                Mark Delivered
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Decline Modal */}
      {declineModal && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await respondAssignment(declineModal.deliveryId, 'decline', declineReason);
              setDeclineModal(null);
            }}
            className="w-full max-w-sm rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs"
          >
            <h3 className="text-sm font-bold">Decline Assignment ({declineModal.deliveryRef})</h3>
            <textarea
              required
              rows={3}
              value={declineReason}
              onChange={(e) => setDeclineReason(e.target.value)}
              placeholder="Explain why you cannot take this delivery (vehicle issue, distance, closing shift)..."
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <div className="flex gap-2">
              <button type="button" onClick={() => setDeclineModal(null)} className="flex-1 rounded-xl border border-[var(--border-subtle)] py-2">
                Cancel
              </button>
              <button type="submit" className="flex-1 rounded-xl bg-rose-600 text-white py-2 font-bold">
                Confirm Decline
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Issue Modal */}
      {issueModal && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await fetch(`/api/rider/deliveries/${issueModal.deliveryId}/issue`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(issueForm),
              });
              if (res.ok) {
                setFeedback(`Issue logged for ${issueModal.deliveryRef}. Dispatch manager notified.`);
                setIssueModal(null);
                setIssueForm({ issueType: 'customer_unavailable', severity: 'medium', description: '' });
              }
            }}
            className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs"
          >
            <h3 className="text-sm font-bold flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-400" /> Report Delivery Issue ({issueModal.deliveryRef})
            </h3>
            <select
              value={issueForm.issueType}
              onChange={(e) => setIssueForm((f) => ({ ...f, issueType: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="customer_unavailable">Customer Unavailable</option>
              <option value="customer_unreachable">Customer Phone Unreachable</option>
              <option value="incorrect_address">Incorrect / Incomplete Address</option>
              <option value="delivery_delayed">Traffic / Route Delay</option>
              <option value="vehicle_breakdown">Vehicle Breakdown</option>
              <option value="payment_problem">Payment / Cash Dispute</option>
              <option value="package_damaged">Package Spilled / Damaged</option>
              <option value="other">Other</option>
            </select>
            <select
              value={issueForm.severity}
              onChange={(e) => setIssueForm((f) => ({ ...f, severity: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="low">Low Severity</option>
              <option value="medium">Medium Severity</option>
              <option value="high">High Severity</option>
              <option value="critical">Critical / Emergency</option>
            </select>
            <textarea
              required
              rows={3}
              value={issueForm.description}
              onChange={(e) => setIssueForm((f) => ({ ...f, description: e.target.value }))}
              placeholder="Describe what happened..."
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setIssueModal(null)} className="flex-1 rounded-xl border border-[var(--border-subtle)] py-2">
                Cancel
              </button>
              <button type="submit" className="flex-1 rounded-xl bg-amber-600 text-white py-2 font-bold">
                Send Report
              </button>
            </div>
          </form>
        </div>
      )}
    </PortalShell>
  );
}
