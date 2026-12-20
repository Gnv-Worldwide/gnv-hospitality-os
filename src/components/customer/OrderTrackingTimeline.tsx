'use client';

import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Bike,
  CheckCircle2,
  Clock,
  ExternalLink,
  MapPin,
  Navigation,
  RefreshCw,
} from 'lucide-react';

export interface OrderEtaHistoryItem {
  id: string;
  previous_minutes: number | null;
  new_minutes: number;
  estimated_ready_at: string | null;
  reason: string;
  created_at: string;
}

export interface DeliveryTrackingInfo {
  id: string;
  deliveryRef: string;
  status: string;
  deliveryFee: number;
  estimatedPickupAt: string | null;
  estimatedArrivalAt: string | null;
  trackingEnabled: boolean;
  lastLatitude: number | null;
  lastLongitude: number | null;
  lastLocationAt: string | null;
  locationStatusMessage: string;
  pickupAddress: string;
  deliveryAddress: string;
  rider: {
    firstName: string;
    photoUrl: string;
    vehicleType: string;
    vehiclePlate: string;
  } | null;
}

function getStagesForOrderType(orderType: string) {
  if (orderType === 'delivery') {
    return [
      { key: 'received', label: 'Submitted' },
      { key: 'accepted', label: 'Confirmed' },
      { key: 'preparing', label: 'Preparing' },
      { key: 'ready', label: 'Ready' },
      { key: 'rider_assigned', label: 'Rider Assigned' },
      { key: 'out_for_delivery', label: 'Out for Delivery' },
      { key: 'completed', label: 'Delivered' },
    ];
  }
  if (orderType === 'takeaway' || orderType === 'pickup') {
    return [
      { key: 'received', label: 'Submitted' },
      { key: 'accepted', label: 'Confirmed' },
      { key: 'preparing', label: 'Preparing' },
      { key: 'ready', label: 'Ready for Pickup' },
      { key: 'completed', label: 'Picked Up' },
    ];
  }
  if (orderType === 'room_service') {
    return [
      { key: 'received', label: 'Submitted' },
      { key: 'accepted', label: 'Confirmed' },
      { key: 'preparing', label: 'Preparing' },
      { key: 'ready', label: 'On Tray' },
      { key: 'completed', label: 'Delivered to Room' },
    ];
  }
  return [
    { key: 'received', label: 'Submitted' },
    { key: 'accepted', label: 'Confirmed' },
    { key: 'preparing', label: 'Preparing' },
    { key: 'ready', label: 'Ready' },
    { key: 'served', label: 'Served' },
  ];
}

function resolveStageIndex(
  orderType: string,
  orderStatus: string,
  effectiveStatus: string,
  delivery?: DeliveryTrackingInfo | null
): number {
  const st = (effectiveStatus || orderStatus || 'received').toLowerCase();
  if (orderType === 'delivery') {
    if (delivery) {
      const ds = delivery.status;
      if (ds === 'delivered' || ds === 'completed' || st === 'completed') return 6;
      if (['picked_up', 'on_the_way', 'arrived_at_destination'].includes(ds) || st === 'out_for_delivery') return 5;
      if (['rider_assigned', 'accepted_by_rider', 'arrived_at_pickup'].includes(ds)) return 4;
      if (ds === 'awaiting_rider' || st === 'ready') return 3;
    }
    const map: Record<string, number> = { received: 0, accepted: 1, preparing: 2, ready: 3, out_for_delivery: 5, completed: 6 };
    return map[st] ?? 0;
  }
  if (orderType === 'takeaway' || orderType === 'pickup' || orderType === 'room_service') {
    const map: Record<string, number> = { received: 0, accepted: 1, preparing: 2, ready: 3, served: 4, completed: 4 };
    return map[st] ?? 0;
  }
  const map: Record<string, number> = { received: 0, accepted: 1, preparing: 2, ready: 3, served: 4, completed: 4 };
  return map[st] ?? 0;
}

export function OrderTrackingTimeline({
  orderType,
  status,
  effectiveStatus,
  estimatedPrepMinutes,
  estimatedReadyAt,
  estimatedDeliveryAt,
  rejectionReason,
  etaHistory = [],
  delivery,
  customerNotifications = [],
}: {
  orderType: string;
  status: string;
  effectiveStatus: string;
  estimatedPrepMinutes?: number | null;
  estimatedReadyAt?: string | null;
  estimatedDeliveryAt?: string | null;
  rejectionReason?: string;
  etaHistory?: OrderEtaHistoryItem[];
  delivery?: DeliveryTrackingInfo | null;
  customerNotifications?: Array<{ id: string; title: string; message: string; created_at: string }>;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showMap, setShowMap] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  if (status === 'cancelled' || status === 'rejected') {
    return (
      <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-300 space-y-1">
        <div className="font-bold flex items-center gap-1.5">
          <AlertCircle className="w-4 h-4 shrink-0" />
          Order {status === 'rejected' ? 'Declined by Department' : 'Cancelled'}
        </div>
        {rejectionReason && <p className="text-[11px] text-rose-200/90">Reason: {rejectionReason}</p>}
      </div>
    );
  }

  const stages = getStagesForOrderType(orderType);
  const currentIdx = resolveStageIndex(orderType, status, effectiveStatus, delivery);

  const targetEtaIso =
    orderType === 'delivery'
      ? delivery?.estimatedArrivalAt || estimatedDeliveryAt || estimatedReadyAt
      : estimatedReadyAt;

  const remainingMins =
    targetEtaIso && !['completed', 'served'].includes(status)
      ? Math.max(0, Math.ceil((new Date(targetEtaIso).getTime() - nowMs) / 60_000))
      : null;

  const hasLiveCoords =
    delivery &&
    delivery.trackingEnabled &&
    typeof delivery.lastLatitude === 'number' &&
    typeof delivery.lastLongitude === 'number';

  return (
    <div className="space-y-3">
      {/* Type-Specific Stepper */}
      <div
        className={`grid gap-1.5 text-[10px] text-center ${
          stages.length >= 7 ? 'grid-cols-4 sm:grid-cols-7' : 'grid-cols-5'
        }`}
      >
        {stages.map((st, idx) => (
          <div key={st.key} className="space-y-1">
            <div
              className={`h-2 rounded-full transition-colors ${
                idx <= currentIdx ? 'bg-emerald-500' : 'bg-[var(--bg-elevated)]'
              }`}
            />
            <div className={idx <= currentIdx ? 'text-emerald-400 font-semibold leading-tight' : 'text-[var(--text-secondary)] leading-tight'}>
              {st.label}
            </div>
          </div>
        ))}
      </div>

      {/* Waiting Time & Live ETA Card */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2">
          <Clock className="w-4 h-4 text-sky-400 shrink-0" />
          <div>
            {status === 'received' ? (
              <span className="font-semibold text-amber-300">
                Waiting for Kitchen / Bar confirmation (ETA will appear once accepted)
              </span>
            ) : ['completed', 'served'].includes(status) ? (
              <span className="font-semibold text-emerald-400 inline-flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" /> Order Complete
              </span>
            ) : (
              <span>
                {estimatedPrepMinutes ? (
                  <>
                    Prep Estimate: <strong>{estimatedPrepMinutes} mins</strong>{' '}
                  </>
                ) : null}
                {targetEtaIso && (
                  <span className="text-[var(--text-secondary)]">
                    • Est. {orderType === 'delivery' ? 'Arrival' : 'Ready'}:{' '}
                    <strong className="text-[var(--text-primary)]">
                      {new Date(targetEtaIso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </strong>
                  </span>
                )}
              </span>
            )}
          </div>
        </div>
        {remainingMins !== null && status !== 'received' && (
          <span className="rounded-full bg-sky-500/15 border border-sky-500/30 px-2.5 py-0.5 text-[11px] font-bold text-sky-300 tabular-nums">
            {remainingMins > 0 ? `~${remainingMins} min remaining` : 'Any moment now'}
          </span>
        )}
      </div>

      {/* ETA Adjustment Log */}
      {etaHistory.length > 1 && (
        <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-[11px] space-y-1">
          <div className="font-semibold text-amber-300 flex items-center gap-1">
            <RefreshCw className="w-3 h-3" /> Latest Waiting-Time Update
          </div>
          <div className="text-[var(--text-secondary)]">
            Updated to <strong>{etaHistory[0].new_minutes} mins</strong>: {etaHistory[0].reason}
          </div>
        </div>
      )}

      {/* Delivery Rider & Live GPS Card */}
      {orderType === 'delivery' && delivery && (
        <div className="rounded-xl border border-sky-500/25 bg-sky-500/5 p-3.5 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-sky-500/20 flex items-center justify-center text-sky-300 shrink-0">
                <Bike className="w-4 h-4" />
              </div>
              <div>
                <div className="font-semibold">
                  {delivery.rider
                    ? `Rider: ${delivery.rider.firstName} (${delivery.rider.vehicleType}${
                        delivery.rider.vehiclePlate ? ` • ${delivery.rider.vehiclePlate}` : ''
                      })`
                    : 'Awaiting Rider Assignment'}
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Ref: {delivery.deliveryRef} • Status:{' '}
                  <strong className="uppercase text-sky-300">{delivery.status.replace(/_/g, ' ')}</strong>
                </div>
              </div>
            </div>

            {hasLiveCoords && (
              <button
                type="button"
                onClick={() => setShowMap((s) => !s)}
                className="inline-flex items-center gap-1 rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-3 py-1.5 text-[11px] font-semibold"
              >
                <Navigation className="w-3.5 h-3.5" /> {showMap ? 'Hide Live Map' : 'Track Live Map'}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1">
              <MapPin className="w-3.5 h-3.5 text-emerald-400" /> {delivery.locationStatusMessage}
            </span>
            {delivery.lastLocationAt && (
              <span>
                Last update: {new Date(delivery.lastLocationAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </span>
            )}
          </div>

          {showMap && hasLiveCoords && (
            <div className="rounded-xl overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-app)] space-y-2 p-2">
              <iframe
                title={`Rider live map for ${delivery.deliveryRef}`}
                className="w-full h-56 rounded-lg border-0"
                loading="lazy"
                src={`https://www.openstreetmap.org/export/embed.html?bbox=${Number(delivery.lastLongitude) - 0.01},${
                  Number(delivery.lastLatitude) - 0.01
                },${Number(delivery.lastLongitude) + 0.01},${Number(delivery.lastLatitude) + 0.01}&layer=mapnik&marker=${
                  delivery.lastLatitude
                },${delivery.lastLongitude}`}
              />
              <div className="flex items-center justify-between px-1 text-[11px]">
                <span className="font-mono text-[var(--text-secondary)]">
                  GPS: {Number(delivery.lastLatitude).toFixed(5)}, {Number(delivery.lastLongitude).toFixed(5)}
                </span>
                <a
                  href={`https://www.google.com/maps?q=${delivery.lastLatitude},${delivery.lastLongitude}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-sky-400 hover:underline font-semibold"
                >
                  Open in Maps <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Recent Order Notifications Log */}
      {customerNotifications.length > 0 && (
        <div className="text-[11px] text-[var(--text-secondary)] space-y-0.5">
          {customerNotifications.slice(0, 2).map((n) => (
            <div key={n.id} className="truncate">
              • <span className="font-medium text-[var(--text-primary)]">{n.title}</span> — {n.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
