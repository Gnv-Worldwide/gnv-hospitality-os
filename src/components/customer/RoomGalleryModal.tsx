'use client';

import React, { useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

export interface GalleryRoomDetails {
  roomNumber: string;
  roomName?: string;
  categoryName: string;
  bedType?: string;
  maxOccupancy: number;
  pricePerNight: number;
  currency: string;
  description: string;
  facilities: string[];
  images: string[];
  available?: boolean;
  onReserve?: () => void;
}

export function RoomGalleryModal({
  room,
  onClose,
}: {
  room: GalleryRoomDetails;
  onClose: () => void;
}) {
  const photos = room.images.length > 0 ? room.images : ['/images/room-suite.svg'];
  const [activeIdx, setActiveIdx] = useState(0);
  const currentUrl = photos[activeIdx] || photos[0]!;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-3 sm:p-6 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="relative bg-black">
          <img
            src={currentUrl}
            alt={`Room ${room.roomNumber} photo ${activeIdx + 1}`}
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).src = '/images/room-suite.svg';
            }}
            className="w-full h-64 sm:h-96 object-cover"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close room gallery"
            className="absolute top-3 right-3 p-2 rounded-full bg-black/70 text-white hover:bg-black"
          >
            <X className="w-4 h-4" />
          </button>
          <div className="absolute bottom-3 left-3 px-2.5 py-1 rounded-full bg-black/70 text-white text-xs font-semibold">
            {activeIdx + 1} / {photos.length}
          </div>
          {photos.length > 1 && (
            <>
              <button
                type="button"
                aria-label="Previous room photo"
                onClick={() => setActiveIdx((i) => (i - 1 + photos.length) % photos.length)}
                className="absolute left-3 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/70 text-white hover:bg-black"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                aria-label="Next room photo"
                onClick={() => setActiveIdx((i) => (i + 1) % photos.length)}
                className="absolute right-3 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/70 text-white hover:bg-black"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </>
          )}
        </div>

        {photos.length > 1 && (
          <div className="flex gap-2 p-3 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-app)]">
            {photos.map((url, idx) => (
              <button
                key={`${url}-${idx}`}
                type="button"
                onClick={() => setActiveIdx(idx)}
                className={`shrink-0 rounded-lg overflow-hidden border-2 ${
                  idx === activeIdx ? 'border-sky-500' : 'border-transparent opacity-70 hover:opacity-100'
                }`}
              >
                <img
                  src={url}
                  alt={`Thumbnail ${idx + 1}`}
                  loading="lazy"
                  decoding="async"
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).src = '/images/room-suite.svg';
                  }}
                  className="w-16 h-12 object-cover"
                />
              </button>
            ))}
          </div>
        )}

        <div className="p-5 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-sky-400">
                {room.categoryName}
              </div>
              <h3 className="text-lg font-bold">
                Room {room.roomNumber}{room.roomName ? ` — ${room.roomName}` : ''}
              </h3>
              <p className="text-xs text-[var(--text-secondary)]">
                Max {room.maxOccupancy} guests{room.bedType ? ` • ${room.bedType}` : ''}
              </p>
            </div>
            <div className="text-right">
              <div className="text-lg font-bold tabular-nums text-emerald-400">
                {formatMoney(room.pricePerNight, room.currency)}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">per night</div>
            </div>
          </div>

          {room.description && (
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">{room.description}</p>
          )}

          {room.facilities.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {room.facilities.map((fac) => (
                <span
                  key={fac}
                  className="px-2.5 py-1 rounded-lg bg-[var(--bg-elevated)] text-[11px] text-[var(--text-secondary)]"
                >
                  {fac}
                </span>
              ))}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-[var(--border-subtle)] text-xs"
            >
              Close
            </button>
            {room.onReserve && room.available !== false && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  room.onReserve?.();
                }}
                className="px-5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
              >
                Reserve This Room
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
