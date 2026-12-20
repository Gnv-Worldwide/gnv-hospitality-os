'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Building2, MapPin, Search, Star, UtensilsCrossed, BedDouble, Wine, Sparkles, Compass } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

interface PublicBusiness {
  id: string;
  slug: string;
  name: string;
  category: string;
  currency: string;
  logoUrl: string;
  coverUrl: string;
  description: string;
  phone: string;
  operatingHours: string;
  services: string[];
  ratingAvg: number;
  reviewCount: number;
  address: string;
  city: string;
  state: string;
  country: string;
  distanceKm: number | null;
  minRoomPrice: number | null;
  minMenuPrice: number | null;
  availableRoomsCount: number;
}

const CATEGORIES = [
  'All',
  'Hotels',
  'Restaurants',
  'Bars',
  'Clubs',
  'Lounges',
  'Resorts',
  'Guest houses',
  'Event centres',
];

export function BusinessDirectory({
  compact = false,
  initialBusinesses,
}: {
  compact?: boolean;
  initialBusinesses?: PublicBusiness[];
}) {
  const [businesses, setBusinesses] = useState<PublicBusiness[]>(initialBusinesses || []);
  const [loading, setLoading] = useState(!initialBusinesses);
  const [loadErr, setLoadErr] = useState('');
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('All');
  const [location, setLocation] = useState('');
  const [service, setService] = useState('');
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [visibleCount, setVisibleCount] = useState(9);

  const loadDirectory = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setLoadErr('');
    try {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (category && category !== 'All') params.set('category', category);
      if (location) params.set('location', location);
      if (service) params.set('service', service);
      if (coords) {
        params.set('lat', String(coords.lat));
        params.set('lng', String(coords.lng));
      }
      const res = await fetch(`/api/public/businesses?${params.toString()}`, { signal });
      if (!res.ok) {
        throw new Error('Unable to load venues right now.');
      }
      const data = await res.json();
      setBusinesses(data.businesses || []);
      setVisibleCount(9);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      setLoadErr('Could not load hospitality directory. Tap Retry to refresh.');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [q, category, location, service, coords]);

  const isInitialMountRef = React.useRef(true);
  const skipInitialFetchRef = React.useRef(Boolean(initialBusinesses));

  useEffect(() => {
    if (skipInitialFetchRef.current && !q && category === 'All' && !location && !service && !coords) {
      skipInitialFetchRef.current = false;
      isInitialMountRef.current = false;
      return;
    }
    const controller = new AbortController();
    const delay = isInitialMountRef.current ? 0 : 200;
    isInitialMountRef.current = false;
    const timer = setTimeout(() => {
      loadDirectory(controller.signal);
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [loadDirectory, q, category, location, service, coords]);

  const useNearby = () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => undefined
    );
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
          <div className="relative md:col-span-2">
            <Search className="w-4 h-4 text-[var(--text-secondary)] absolute left-3.5 top-3" />
            <input
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search hotels, restaurants, bars, clubs..."
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-10 pr-3 py-2.5 text-sm focus:outline-none focus:border-sky-500"
            />
          </div>
          <div className="relative">
            <MapPin className="w-4 h-4 text-[var(--text-secondary)] absolute left-3.5 top-3" />
            <input
              type="text"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder="City or state (e.g. Lagos)"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-10 pr-3 py-2.5 text-sm focus:outline-none focus:border-sky-500"
            />
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={service}
              onChange={(e) => setService(e.target.value)}
              placeholder="Service (e.g. Dining, VIP)"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 text-sm focus:outline-none focus:border-sky-500"
            />
            <button
              type="button"
              onClick={useNearby}
              title="Sort by nearby distance"
              className={`px-3 rounded-xl border text-xs font-medium shrink-0 flex items-center gap-1 ${
                coords
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-400'
                  : 'border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)]'
              }`}
            >
              <Compass className="w-4 h-4" />
              <span className="hidden sm:inline">Nearby</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          {CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCategory(cat)}
              className={`px-3 py-1.5 rounded-full text-xs font-medium border transition ${
                category === cat
                  ? 'bg-sky-500/15 text-sky-400 border-sky-500/40'
                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-64 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] animate-pulse" />
          ))}
        </div>
      ) : loadErr ? (
        <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-6 text-center space-y-2">
          <div className="text-sm font-semibold text-rose-400">{loadErr}</div>
          <button
            type="button"
            onClick={() => loadDirectory()}
            className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2 text-xs font-semibold"
          >
            Retry
          </button>
        </div>
      ) : businesses.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-10 text-center space-y-3">
          <Building2 className="w-8 h-8 text-[var(--text-secondary)] mx-auto" />
          <div className="text-base font-semibold">No hospitality businesses matched your filter</div>
          <p className="text-xs text-[var(--text-secondary)] max-w-md mx-auto">
            Try clearing your search filters, or register a new hotel, restaurant, bar, or club on HOSPITALITY OS.
          </p>
          <Link
            href="/register-business"
            className="inline-flex items-center gap-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2 text-xs font-semibold"
          >
            Register Your Business
          </Link>
        </div>
      ) : (
        <div className="space-y-4">
        <div className={`grid grid-cols-1 md:grid-cols-2 ${compact ? 'lg:grid-cols-3' : 'lg:grid-cols-3'} gap-5`}>
          {businesses.slice(0, visibleCount).map((biz, idx) => (
            <Link
              key={biz.id}
              href={`/b/${biz.slug}`}
              className="group rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-sky-500/50 transition overflow-hidden flex flex-col justify-between"
            >
              <div>
                {biz.coverUrl && (
                  <div className="h-32 w-full overflow-hidden relative bg-[var(--bg-elevated)]">
                    <img
                      src={biz.coverUrl}
                      alt={biz.name}
                      loading={idx < 3 ? 'eager' : 'lazy'}
                      decoding="async"
                      fetchPriority={idx === 0 ? 'high' : 'auto'}
                      className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                    />
                    <span className="absolute top-2.5 right-2.5 px-2.5 py-0.5 rounded-full bg-black/65 text-white text-[10px] font-semibold">
                      {biz.operatingHours}
                    </span>
                  </div>
                )}
              <div className="p-5 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-11 h-11 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center font-bold text-sky-400 shrink-0 overflow-hidden">
                      {biz.logoUrl ? (
                        <img src={biz.logoUrl} alt={biz.name} loading="lazy" decoding="async" className="w-full h-full object-cover" />
                      ) : (
                        biz.name.slice(0, 2).toUpperCase()
                      )}
                    </div>
                    <div className="min-w-0">
                      <h3 className="font-semibold text-base truncate group-hover:text-sky-400 transition">
                        {biz.name}
                      </h3>
                      <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                        <span className="px-2 py-0.5 rounded-md bg-[var(--bg-elevated)] font-medium">
                          {biz.category}
                        </span>
                        {biz.distanceKm !== null && <span>• {biz.distanceKm} km away</span>}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 text-xs font-semibold text-amber-400 shrink-0">
                    <Star className="w-3.5 h-3.5 fill-amber-400" />
                    <span>{biz.ratingAvg ? biz.ratingAvg.toFixed(1) : 'New'}</span>
                  </div>
                </div>

                <p className="text-xs text-[var(--text-secondary)] line-clamp-2 leading-relaxed">
                  {biz.description || `${biz.category} operating ${biz.operatingHours}`}
                </p>

                <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                  <MapPin className="w-3.5 h-3.5 shrink-0 text-sky-400" />
                  <span className="truncate">
                    {biz.address}, {biz.city}, {biz.state}
                  </span>
                </div>
                {biz.phone && (
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    Contact: {biz.phone}
                  </div>
                )}

                <div className="flex flex-wrap gap-1.5 pt-1">
                  {biz.services.slice(0, 4).map((srv) => (
                    <span
                      key={srv}
                      className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
                    >
                      <Sparkles className="w-2.5 h-2.5 text-sky-400" />
                      {srv}
                    </span>
                  ))}
                </div>
              </div>
              </div>

              <div className="px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 flex items-center justify-between text-xs">
                <div className="flex items-center gap-3 text-[var(--text-secondary)]">
                  {biz.minRoomPrice !== null && (
                    <span className="inline-flex items-center gap-1">
                      <BedDouble className="w-3.5 h-3.5 text-emerald-400" />
                      From <strong className="text-[var(--text-primary)]">{formatMoney(biz.minRoomPrice, biz.currency)}</strong>
                    </span>
                  )}
                  {biz.minMenuPrice !== null && (
                    <span className="inline-flex items-center gap-1">
                      {biz.category === 'Bars' || biz.category === 'Clubs' ? (
                        <Wine className="w-3.5 h-3.5 text-sky-400" />
                      ) : (
                        <UtensilsCrossed className="w-3.5 h-3.5 text-sky-400" />
                      )}
                      Menu from <strong className="text-[var(--text-primary)]">{formatMoney(biz.minMenuPrice, biz.currency)}</strong>
                    </span>
                  )}
                </div>
                <span className="font-semibold text-sky-400 group-hover:translate-x-0.5 transition">Explore →</span>
              </div>
            </Link>
          ))}
        </div>
        {businesses.length > visibleCount && (
          <div className="flex justify-center pt-2">
            <button
              type="button"
              onClick={() => setVisibleCount((c) => c + 9)}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-elevated)] px-5 py-2.5 text-xs font-semibold"
            >
              Show More Venues ({businesses.length - visibleCount} remaining)
            </button>
          </div>
        )}
        </div>
      )}
    </div>
  );
}
