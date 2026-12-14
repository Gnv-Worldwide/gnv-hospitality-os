'use client';

import React, { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import {
  ArrowLeft,
  ArrowRight,
  BedDouble,
  Calendar,
  CheckCircle2,
  Clock,
  MapPin,
  Minus,
  Phone,
  Plus,
  QrCode,
  ShoppingCart,
  Sparkles,
  Star,
  UtensilsCrossed,
  Wine,
} from 'lucide-react';
import {
  CartBusinessMeta,
  resolveMenuImage,
  resolveRoomImage,
  useCustomerCart,
} from '@/components/customer/CartContext';
import {
  PaymentVerificationModal,
  PendingGatewaySession,
} from '@/components/customer/PaymentVerificationModal';
import { formatMoney } from '@/lib/utils/format';

interface RoomItem {
  id: string;
  branchId: string;
  roomNumber: string;
  floor: string;
  categoryName: string;
  maxOccupancy: number;
  amenities: string[];
  images: string[];
  pricePerNight: number;
  description: string;
  status: string;
  availableForDates: boolean;
}

interface MenuItem {
  id: string;
  department_id: string;
  department_name: string;
  department_type: string;
  category_id: string | null;
  category_name: string;
  name: string;
  description: string;
  image_url: string;
  product_type: string;
  unit: string;
  selling_price: number;
  original_price: number;
  is_popular: number;
  special_offer_label: string;
  is_fractional: number;
  bottle_volume_ml: number;
  serving_size_ml: number;
}

function PublicBusinessContent() {
  const params = useParams<{ slug: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const slug = params.slug;
  const qrToken = searchParams.get('qrToken') || '';
  const qrOrderType = searchParams.get('orderType') as 'dine_in' | 'room_service' | null;
  const qrLabel = searchParams.get('label') || '';
  const qrBranchId = searchParams.get('branchId') || '';

  const {
    business: cartBiz,
    items: cartItems,
    totalCount,
    subtotal: cartSubtotal,
    taxAmount: cartTax,
    serviceCharge: cartService,
    totalWithCharges: cartTotal,
    addToCart,
    updateQuantity,
    clearCart,
    recordViewedBusiness,
  } = useCustomerCart();

  const [data, setData] = useState<{
    business: Record<string, unknown>;
    branches: Array<{ id: string; name: string; address: string; city: string; state: string }>;
    activeBranchId: string;
    rooms: RoomItem[];
    menuItems: MenuItem[];
    tables: Array<{ id: string; table_number: string; zone: string }>;
    reviews: Array<{ id: string; rating: number; comment: string; customer_name: string; created_at: string }>;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<'menu' | 'rooms' | 'reviews'>('menu');
  const [deptFilter, setDeptFilter] = useState<'all' | 'food' | 'drinks' | 'service'>('all');
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [menuSearch, setMenuSearch] = useState('');

  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const [checkIn, setCheckIn] = useState(today);
  const [checkOut, setCheckOut] = useState(tomorrow);
  const [selectedBranchId, setSelectedBranchId] = useState(qrBranchId);

  // Room booking modal state
  const [bookingRoom, setBookingRoom] = useState<RoomItem | null>(null);
  const [guestName, setGuestName] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [paymentMethod, setPaymentMethod] = useState('paystack');
  const [bookingStatus, setBookingStatus] = useState<{ ok?: boolean; message: string } | null>(null);
  const [gatewaySession, setGatewaySession] = useState<PendingGatewaySession | null>(null);

  // QR guest express checkout state
  const [qrGuestName, setQrGuestName] = useState('');
  const [qrOrderTypeState, setQrOrderTypeState] = useState<'dine_in' | 'room_service'>(qrOrderType || 'dine_in');
  const [qrTableLabel, setQrTableLabel] = useState(qrLabel);
  const [qrInstructions, setQrInstructions] = useState('');
  const [orderFeedback, setOrderFeedback] = useState<{ ok?: boolean; message: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadBusiness = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (checkIn && checkOut) {
        qs.set('checkIn', checkIn);
        qs.set('checkOut', checkOut);
      }
      if (selectedBranchId) qs.set('branchId', selectedBranchId);
      const res = await fetch(`/api/public/businesses/${slug}?${qs.toString()}`);
      if (!res.ok) {
        setData(null);
        return;
      }
      const json = await res.json();
      setData(json);
      recordViewedBusiness(slug);
      if (!selectedBranchId && json.activeBranchId) {
        setSelectedBranchId(json.activeBranchId);
      }
      if (!qrToken && json.rooms?.length > 0 && json.menuItems?.length === 0) {
        setActiveTab('rooms');
      }
    } finally {
      setLoading(false);
    }
  }, [slug, checkIn, checkOut, selectedBranchId, qrToken, recordViewedBusiness]);

  useEffect(() => {
    loadBusiness();
  }, [loadBusiness]);

  const currency = String(data?.business?.currency || 'NGN');
  const taxRate = Number(data?.business?.taxRate || 0);
  const serviceRate = Number(data?.business?.serviceChargeRate || 0);
  const activeBranch = data?.branches.find((b) => b.id === data.activeBranchId) || data?.branches[0];

  const bizMeta: CartBusinessMeta | null = useMemo(() => {
    if (!data) return null;
    return {
      businessId: String(data.business.id),
      businessSlug: String(data.business.slug),
      businessName: String(data.business.name),
      branchId: data.activeBranchId,
      branchName: activeBranch?.name || 'Main Branch',
      currency,
      taxRate,
      serviceChargeRate: serviceRate,
      supportsDelivery: Boolean(data.business.supportsDelivery ?? true),
      deliveryFee: Number(data.business.deliveryFee ?? 1500),
    };
  }, [data, activeBranch, currency, taxRate, serviceRate]);

  const isSameCartBiz = Boolean(cartBiz && bizMeta && cartBiz.businessId === bizMeta.businessId);
  const visibleCartItems = isSameCartBiz ? cartItems : [];
  const visibleCartCount = isSameCartBiz ? totalCount : 0;

  const nights = useMemo(() => {
    const s = new Date(`${checkIn}T00:00:00Z`).getTime();
    const e = new Date(`${checkOut}T00:00:00Z`).getTime();
    return Math.max(1, Math.round((e - s) / 86_400_000));
  }, [checkIn, checkOut]);

  const filteredMenu = useMemo(() => {
    const items = data?.menuItems || [];
    return items.filter((item) => {
      if (deptFilter === 'food' && item.product_type !== 'prepared_food') return false;
      if (deptFilter === 'drinks' && item.product_type !== 'beverage') return false;
      if (deptFilter === 'service' && item.product_type !== 'service') return false;
      if (categoryFilter !== 'All' && item.category_name !== categoryFilter) return false;
      if (menuSearch.trim()) {
        const hay = `${item.name} ${item.description} ${item.category_name}`.toLowerCase();
        if (!hay.includes(menuSearch.trim().toLowerCase())) return false;
      }
      return true;
    });
  }, [data?.menuItems, deptFilter, categoryFilter, menuSearch]);

  const menuCategories = useMemo(() => {
    const items = data?.menuItems || [];
    const scoped = items.filter((item) => {
      if (deptFilter === 'food') return item.product_type === 'prepared_food';
      if (deptFilter === 'drinks') return item.product_type === 'beverage';
      if (deptFilter === 'service') return item.product_type === 'service';
      return true;
    });
    return ['All', ...Array.from(new Set(scoped.map((i) => i.category_name)))];
  }, [data?.menuItems, deptFilter]);

  const handleBookRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bookingRoom || !data) return;
    setSubmitting(true);
    setBookingStatus(null);
    try {
      const res = await fetch('/api/customer/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId: data.business.id,
          branchId: bookingRoom.branchId,
          roomId: bookingRoom.id,
          checkInDate: checkIn,
          checkOutDate: checkOut,
          guestName: guestName || undefined,
          guestPhone,
          paymentMethod,
        }),
      });
      const json = await res.json();
      if (res.status === 401 || res.status === 403) {
        router.push(`/login?next=/b/${slug}`);
        return;
      }
      if (!res.ok) {
        setBookingStatus({ ok: false, message: json.error || 'Booking failed' });
        return;
      }
      setBookingRoom(null);
      if (json.requiresPaymentVerification && json.paymentGateway) {
        setGatewaySession({
          reservationId: json.reservationId,
          entityRef: json.bookingRef,
          businessName: String(data.business.name),
          amount: json.totalAmount,
          currency,
          provider: json.paymentGateway.provider === 'flutterwave' ? 'flutterwave' : 'paystack',
          gatewayRef: json.paymentGateway.reference,
          mode: json.paymentGateway.mode,
          instructions: json.paymentGateway.instructions,
        });
      } else {
        setBookingStatus({
          ok: true,
          message: `Reservation ${json.bookingRef} confirmed! Total: ${formatMoney(json.totalAmount, currency)}.`,
        });
      }
      loadBusiness();
    } finally {
      setSubmitting(false);
    }
  };

  const handleQrSubmitOrder = async () => {
    if (!data || visibleCartItems.length === 0 || !qrToken) return;
    setSubmitting(true);
    setOrderFeedback(null);
    try {
      const res = await fetch('/api/public/qr/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          qrToken,
          guestName: qrGuestName || undefined,
          businessId: data.business.id,
          branchId: data.activeBranchId,
          orderType: qrOrderTypeState,
          tableOrRoomLabel: qrTableLabel,
          specialInstructions: qrInstructions,
          paymentMethod: 'cash',
          payNow: false,
          items: visibleCartItems.map((c) => ({
            productId: c.product.id,
            quantity: c.quantity,
            servingUnit: c.servingUnit,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setOrderFeedback({ ok: false, message: json.error || 'QR order submission failed' });
        return;
      }
      const routedNames = (json.departmentOrders || [])
        .map((d: { departmentName: string }) => d.departmentName)
        .join(' & ');
      setOrderFeedback({
        ok: true,
        message: `QR Order ${json.orderRef} submitted cleanly and routed to ${routedNames}!`,
      });
      clearCart();
      setQrInstructions('');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="min-h-screen bg-[var(--bg-app)] p-8 flex items-center justify-center text-sm text-[var(--text-secondary)]">
        Loading venue menu and rooms...
      </div>
    );
  }

  if (!data) {
    return (
      <div className="min-h-screen bg-[var(--bg-app)] p-8 text-center space-y-4">
        <div className="text-lg font-bold">Venue Not Found</div>
        <Link href="/customer" className="text-sky-400 text-sm hover:underline">
          Return to Customer Portal
        </Link>
      </div>
    );
  }

  const biz = data.business;

  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] pb-24">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 backdrop-blur-md px-4 sm:px-6 h-16 flex items-center justify-between">
        <Link href="/customer" className="inline-flex items-center gap-2 text-xs sm:text-sm font-medium hover:text-sky-400">
          <ArrowLeft className="w-4 h-4" /> Back to Marketplace
        </Link>
        <div className="flex items-center gap-2.5 text-xs sm:text-sm">
          <Link
            href="/customer?tab=cart"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-semibold"
          >
            <ShoppingCart className="w-4 h-4" />
            <span>Cart ({totalCount})</span>
          </Link>
          <Link href="/customer?tab=orders" className="hidden sm:inline-flex px-3 py-1.5 rounded-xl border border-[var(--border-subtle)]">
            My Orders
          </Link>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        {/* Hero Profile Banner */}
        <section className="rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
          {biz.coverUrl ? (
            <div className="h-44 sm:h-56 w-full relative overflow-hidden">
              <img src={String(biz.coverUrl)} alt={String(biz.name)} className="w-full h-full object-cover" />
              <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/25 to-transparent" />
            </div>
          ) : null}
          <div className="p-6 sm:p-8 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2.5">
                {biz.logoUrl ? (
                  <img
                    src={String(biz.logoUrl)}
                    alt="Logo"
                    className="w-11 h-11 rounded-xl border border-[var(--border-subtle)] object-cover"
                  />
                ) : null}
                <span className="px-2.5 py-1 rounded-full bg-sky-500/15 text-sky-400 text-xs font-semibold">
                  {String(biz.category)}
                </span>
                <span className="inline-flex items-center gap-1 text-xs text-amber-400 font-semibold">
                  <Star className="w-3.5 h-3.5 fill-amber-400" />
                  {Number(biz.ratingAvg || 0).toFixed(1)} ({String(biz.reviewCount || 0)} reviews)
                </span>
                <span className="inline-flex items-center gap-1 text-xs text-[var(--text-secondary)]">
                  <Clock className="w-3.5 h-3.5" /> {String(biz.operatingHours)}
                </span>
              </div>
              <h1 className="text-2xl sm:text-4xl font-bold tracking-tight">{String(biz.name)}</h1>
              <p className="text-sm text-[var(--text-secondary)] max-w-2xl">{String(biz.description)}</p>
              <div className="flex flex-wrap gap-4 text-xs text-[var(--text-secondary)] pt-1">
                {activeBranch && (
                  <span className="inline-flex items-center gap-1.5">
                    <MapPin className="w-3.5 h-3.5 text-sky-400" />
                    {activeBranch.address}, {activeBranch.city}, {activeBranch.state}
                  </span>
                )}
                {biz.phone ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Phone className="w-3.5 h-3.5 text-emerald-400" />
                    {String(biz.phone)}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {((biz.services as string[]) || []).map((srv) => (
                  <span
                    key={srv}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]"
                  >
                    <Sparkles className="w-3 h-3 text-sky-400" />
                    {srv}
                  </span>
                ))}
              </div>
            </div>

            {data.branches.length > 1 && (
              <div className="shrink-0">
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Select Branch Location</label>
                <select
                  value={selectedBranchId}
                  onChange={(e) => setSelectedBranchId(e.target.value)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-sm"
                >
                  {data.branches.map((br) => (
                    <option key={br.id} value={br.id}>
                      {br.name} ({br.city})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </section>

        {qrToken && (
          <div className="rounded-2xl border border-sky-500/40 bg-sky-500/10 p-4 flex items-center gap-3 text-xs">
            <QrCode className="w-5 h-5 text-sky-400 shrink-0" />
            <div>
              <div className="font-bold text-sm text-sky-300">QR Express Ordering Active — {qrLabel}</div>
              <div className="text-[var(--text-secondary)]">
                Add items to your cart below and submit straight to Kitchen / Bar without signing in.
              </div>
            </div>
          </div>
        )}

        {bookingStatus && (
          <div
            className={`rounded-xl border p-4 text-sm flex items-center gap-2 ${
              bookingStatus.ok
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-400'
            }`}
          >
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{bookingStatus.message}</span>
          </div>
        )}

        {orderFeedback && (
          <div
            className={`rounded-xl border p-4 text-sm flex items-center justify-between gap-2 ${
              orderFeedback.ok
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-400'
            }`}
          >
            <span>{orderFeedback.message}</span>
            {orderFeedback.ok && (
              <Link href="/customer?tab=orders" className="underline font-semibold shrink-0">
                Track Order →
              </Link>
            )}
          </div>
        )}

        {/* Portal Tabs */}
        <div className="flex flex-wrap gap-2 border-b border-[var(--border-subtle)] pb-2">
          <button
            type="button"
            onClick={() => setActiveTab('menu')}
            className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold ${
              activeTab === 'menu' ? 'bg-sky-600 text-white' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]'
            }`}
          >
            <UtensilsCrossed className="w-4 h-4" /> Food, Drinks & Services ({data.menuItems.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('rooms')}
            className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold ${
              activeTab === 'rooms' ? 'bg-sky-600 text-white' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]'
            }`}
          >
            <BedDouble className="w-4 h-4" /> Hotel Rooms ({data.rooms.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('reviews')}
            className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold ${
              activeTab === 'reviews' ? 'bg-sky-600 text-white' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]'
            }`}
          >
            <Star className="w-4 h-4" /> Reviews ({data.reviews.length})
          </button>
        </div>

        {/* MENU & ORDERING */}
        {activeTab === 'menu' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 space-y-4">
              {/* Department + Search + Category Filter Bar */}
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    {[
                      ['all', 'All Menu'],
                      ['food', 'Food / Kitchen'],
                      ['drinks', 'Drinks / Bar'],
                      ['service', 'Hotel Services'],
                    ].map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => {
                          setDeptFilter(id as typeof deptFilter);
                          setCategoryFilter('All');
                        }}
                        className={`px-3 py-1.5 rounded-xl font-semibold border transition ${
                          deptFilter === id
                            ? 'bg-sky-500/15 text-sky-400 border-sky-500/40'
                            : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    value={menuSearch}
                    onChange={(e) => setMenuSearch(e.target.value)}
                    placeholder="Filter menu items..."
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5 text-xs"
                  />
                </div>

                {/* Category Pills */}
                <div className="flex flex-wrap gap-1.5">
                  {menuCategories.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setCategoryFilter(cat)}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-medium border transition ${
                        categoryFilter === cat
                          ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/40'
                          : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                      }`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              </div>

              {/* Product Cards */}
              {filteredMenu.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-secondary)]">
                  No menu items match this filter.
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {filteredMenu.map((item) => {
                    const qty = visibleCartItems.find((c) => c.product.id === item.id)?.quantity || 0;
                    return (
                      <div
                        key={item.id}
                        className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden flex flex-col justify-between hover:border-sky-500/40 transition"
                      >
                        <div>
                          <div className="relative h-40 w-full overflow-hidden">
                            <img
                              src={resolveMenuImage(item)}
                              alt={item.name}
                              className="w-full h-full object-cover"
                            />
                            {item.special_offer_label && (
                              <span className="absolute top-2.5 left-2.5 px-2.5 py-0.5 rounded-full bg-amber-500 text-slate-950 text-[10px] font-bold">
                                {item.special_offer_label}
                              </span>
                            )}
                            <span className="absolute top-2.5 right-2.5 px-2 py-0.5 rounded-full bg-black/65 text-white text-[10px] font-semibold">
                              {item.category_name}
                            </span>
                          </div>
                          <div className="p-4 space-y-1.5">
                            <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                              <span className="inline-flex items-center gap-1 text-sky-400 font-medium">
                                {item.department_type === 'bar' ? (
                                  <Wine className="w-3 h-3" />
                                ) : (
                                  <UtensilsCrossed className="w-3 h-3" />
                                )}
                                {item.department_name}
                              </span>
                              <span className="text-emerald-400 font-semibold">Available</span>
                            </div>
                            <h3 className="font-bold text-sm">{item.name}</h3>
                            <p className="text-xs text-[var(--text-secondary)] line-clamp-2">{item.description}</p>
                          </div>
                        </div>

                        <div className="px-4 py-3 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2">
                          <div>
                            <span className="font-bold tabular-nums text-base">
                              {formatMoney(item.selling_price, currency)}
                            </span>
                            {Number(item.original_price || 0) > item.selling_price && (
                              <span className="ml-2 text-xs line-through text-[var(--text-secondary)]">
                                {formatMoney(item.original_price, currency)}
                              </span>
                            )}
                            <div className="text-[10px] text-[var(--text-secondary)]">per {item.unit}</div>
                          </div>

                          {qty === 0 ? (
                            <button
                              type="button"
                              onClick={() => bizMeta && addToCart(bizMeta, item, 1)}
                              className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-3.5 py-2 text-xs font-semibold"
                            >
                              <Plus className="w-3.5 h-3.5" /> Add to Cart
                            </button>
                          ) : (
                            <div className="inline-flex items-center gap-2 rounded-xl border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5">
                              <button
                                type="button"
                                onClick={() => updateQuantity(item.id, -1)}
                                className="p-0.5 hover:text-rose-400"
                              >
                                <Minus className="w-3.5 h-3.5" />
                              </button>
                              <span className="text-xs font-bold tabular-nums w-5 text-center">{qty}</span>
                              <button
                                type="button"
                                onClick={() => bizMeta && addToCart(bizMeta, item, 1)}
                                className="p-0.5 hover:text-emerald-400"
                              >
                                <Plus className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Right Sticky Shopping Cart */}
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 h-fit sticky top-20 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="font-bold flex items-center gap-2">
                  <ShoppingCart className="w-4 h-4 text-sky-400" /> Order Cart
                </h3>
                <span className="px-2.5 py-0.5 rounded-full bg-sky-500/15 text-sky-400 text-xs font-semibold">
                  {visibleCartCount} item(s)
                </span>
              </div>

              {visibleCartItems.length === 0 ? (
                <div className="py-8 text-center text-xs text-[var(--text-secondary)]">
                  Tap <strong>Add to Cart</strong> on food, drinks, or services. Items stay saved while you browse.
                </div>
              ) : (
                <>
                  <div className="space-y-2.5 max-h-60 overflow-y-auto divide-y divide-[var(--border-subtle)]">
                    {visibleCartItems.map(({ product, quantity }) => (
                      <div key={product.id} className="pt-2.5 first:pt-0 flex items-center justify-between text-xs gap-2">
                        <div className="min-w-0">
                          <div className="font-semibold truncate">{product.name}</div>
                          <div className="text-[11px] text-[var(--text-secondary)]">
                            {quantity} × {formatMoney(product.selling_price, currency)} → {product.department_name}
                          </div>
                        </div>
                        <span className="font-bold tabular-nums shrink-0">
                          {formatMoney(product.selling_price * quantity, currency)}
                        </span>
                      </div>
                    ))}
                  </div>

                  <div className="space-y-1 pt-2 border-t border-[var(--border-subtle)] text-xs">
                    <div className="flex justify-between text-[var(--text-secondary)]">
                      <span>Subtotal</span>
                      <span className="tabular-nums">{formatMoney(cartSubtotal, currency)}</span>
                    </div>
                    <div className="flex justify-between text-[var(--text-secondary)]">
                      <span>VAT ({taxRate}%)</span>
                      <span className="tabular-nums">{formatMoney(cartTax, currency)}</span>
                    </div>
                    <div className="flex justify-between text-[var(--text-secondary)]">
                      <span>Service Charge ({serviceRate}%)</span>
                      <span className="tabular-nums">{formatMoney(cartService, currency)}</span>
                    </div>
                    <div className="flex justify-between font-bold text-sm pt-1">
                      <span>Est. Total</span>
                      <span className="tabular-nums text-emerald-400">{formatMoney(cartTotal, currency)}</span>
                    </div>
                  </div>

                  {qrToken ? (
                    <div className="space-y-2.5 pt-2 border-t border-[var(--border-subtle)] text-xs">
                      <input
                        placeholder="Your Name (optional)"
                        value={qrGuestName}
                        onChange={(e) => setQrGuestName(e.target.value)}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                      />
                      <select
                        value={qrOrderTypeState}
                        onChange={(e) => setQrOrderTypeState(e.target.value as 'dine_in' | 'room_service')}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                      >
                        <option value="dine_in">Dine-In (Table QR)</option>
                        <option value="room_service">Room Service (Room QR)</option>
                      </select>
                      <input
                        placeholder="Table / Room Label"
                        value={qrTableLabel}
                        onChange={(e) => setQrTableLabel(e.target.value)}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                      />
                      <input
                        placeholder="Special instructions..."
                        value={qrInstructions}
                        onChange={(e) => setQrInstructions(e.target.value)}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                      />
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={handleQrSubmitOrder}
                        className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 text-sm font-semibold"
                      >
                        {submitting ? 'Routing QR Order...' : 'Submit QR Order Now'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => router.push('/customer?tab=cart')}
                      className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-3 text-sm font-semibold"
                    >
                      Proceed to Checkout <ArrowRight className="w-4 h-4" />
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* ROOMS TAB */}
        {activeTab === 'rooms' && (
          <div className="space-y-5">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-wrap items-end gap-4">
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Check-In Date</label>
                <div className="relative">
                  <Calendar className="w-4 h-4 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
                  <input
                    type="date"
                    value={checkIn}
                    min={today}
                    onChange={(e) => setCheckIn(e.target.value)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-9 pr-3 py-2 text-sm"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Check-Out Date</label>
                <div className="relative">
                  <Calendar className="w-4 h-4 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
                  <input
                    type="date"
                    value={checkOut}
                    min={checkIn}
                    onChange={(e) => setCheckOut(e.target.value)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-9 pr-3 py-2 text-sm"
                  />
                </div>
              </div>
              <div className="text-xs text-[var(--text-secondary)] pb-2">
                Stay duration: <strong className="text-[var(--text-primary)]">{nights} night(s)</strong>
              </div>
            </div>

            {data.rooms.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-secondary)]">
                This venue does not list hotel rooms. Browse the Food, Drinks &amp; Services menu!
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                {data.rooms.map((rm) => {
                  const sub = rm.pricePerNight * nights;
                  const estTotal = sub + sub * (taxRate / 100) + sub * (serviceRate / 100);
                  return (
                    <div
                      key={rm.id}
                      className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden flex flex-col justify-between"
                    >
                      <div>
                        <img
                          src={resolveRoomImage(rm.images, rm.categoryName)}
                          alt={`Room ${rm.roomNumber}`}
                          className="w-full h-44 object-cover"
                        />
                        <div className="p-5 space-y-2.5">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-semibold text-sky-400 uppercase tracking-wider">
                              {rm.categoryName}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                                rm.availableForDates
                                  ? 'bg-emerald-500/15 text-emerald-400'
                                  : 'bg-rose-500/15 text-rose-400'
                              }`}
                            >
                              {rm.availableForDates ? 'Available' : 'Booked'}
                            </span>
                          </div>
                          <h3 className="text-lg font-bold">
                            Room {rm.roomNumber} <span className="text-xs font-normal text-[var(--text-secondary)]">• Max {rm.maxOccupancy} guests</span>
                          </h3>
                          <p className="text-xs text-[var(--text-secondary)]">{rm.description}</p>
                          <div className="flex flex-wrap gap-1.5">
                            {rm.amenities.map((am) => (
                              <span
                                key={am}
                                className="px-2 py-0.5 rounded-md bg-[var(--bg-elevated)] text-[11px] text-[var(--text-secondary)]"
                              >
                                {am}
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>

                      <div className="p-5 pt-3 border-t border-[var(--border-subtle)] flex items-end justify-between gap-3">
                        <div>
                          <div className="text-xs text-[var(--text-secondary)]">
                            {formatMoney(rm.pricePerNight, currency)} / night
                          </div>
                          <div className="text-base font-bold tabular-nums">
                            {formatMoney(estTotal, currency)}{' '}
                            <span className="text-[11px] font-normal text-[var(--text-secondary)]">incl. taxes</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={!rm.availableForDates}
                          onClick={() => setBookingRoom(rm)}
                          className="rounded-xl bg-sky-600 hover:bg-sky-500 disabled:bg-slate-700 disabled:text-slate-400 text-white px-4 py-2 text-xs font-semibold transition"
                        >
                          {rm.availableForDates ? 'Reserve Room' : 'Unavailable'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* REVIEWS TAB */}
        {activeTab === 'reviews' && (
          <div className="space-y-3">
            {data.reviews.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-sm text-[var(--text-secondary)]">
                No customer reviews yet.
              </div>
            ) : (
              data.reviews.map((rev) => (
                <div key={rev.id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold">{rev.customer_name}</span>
                    <span className="text-amber-400 font-semibold">★ {rev.rating}/5</span>
                  </div>
                  <p className="text-xs text-[var(--text-secondary)] mt-1">{rev.comment}</p>
                </div>
              ))
            )}
          </div>
        )}
      </main>

      {/* Mobile Persistent Cart Footer Bar */}
      {visibleCartCount > 0 && !qrToken && (
        <div className="fixed bottom-4 left-4 right-4 z-40 lg:hidden">
          <button
            type="button"
            onClick={() => router.push('/customer?tab=cart')}
            className="w-full rounded-2xl bg-emerald-600 text-white px-5 py-3.5 shadow-2xl flex items-center justify-between text-sm font-bold"
          >
            <span className="inline-flex items-center gap-2">
              <ShoppingCart className="w-4 h-4" />
              {visibleCartCount} item(s) • {formatMoney(cartTotal, currency)}
            </span>
            <span>Checkout →</span>
          </button>
        </div>
      )}

      {/* Room Booking Modal */}
      {bookingRoom && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setBookingRoom(null)}>
          <form
            onSubmit={handleBookRoom}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl"
          >
            <h3 className="text-lg font-bold">
              Reserve Room {bookingRoom.roomNumber} ({bookingRoom.categoryName})
            </h3>
            <p className="text-xs text-[var(--text-secondary)]">
              {checkIn} → {checkOut} ({nights} night{nights > 1 ? 's' : ''})
            </p>
            <div className="space-y-3 text-sm">
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Guest Full Name (optional if using account name)</label>
                <input
                  type="text"
                  value={guestName}
                  onChange={(e) => setGuestName(e.target.value)}
                  placeholder="Guest full name"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Phone Number</label>
                <input
                  type="tel"
                  required
                  value={guestPhone}
                  onChange={(e) => setGuestPhone(e.target.value)}
                  placeholder="+234 ..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Payment Method</label>
                <select
                  value={paymentMethod}
                  onChange={(e) => setPaymentMethod(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="paystack">Paystack Online</option>
                  <option value="flutterwave">Flutterwave Online</option>
                  <option value="cash">Pay at Reception</option>
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setBookingRoom(null)}
                className="px-4 py-2 rounded-xl border border-[var(--border-subtle)] text-xs font-medium"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
              >
                {submitting ? 'Confirming...' : 'Confirm Reservation'}
              </button>
            </div>
          </form>
        </div>
      )}

      {gatewaySession && (
        <PaymentVerificationModal
          session={gatewaySession}
          onVerified={(receiptNo) => {
            setBookingStatus({
              ok: true,
              message: `Reservation ${gatewaySession.entityRef} confirmed and paid! Receipt: ${receiptNo}.`,
            });
            setGatewaySession(null);
            loadBusiness();
          }}
          onClose={() => {
            setBookingStatus({
              ok: true,
              message: `Reservation ${gatewaySession.entityRef} confirmed! Complete payment at Reception or via My Bookings.`,
            });
            setGatewaySession(null);
          }}
        />
      )}
    </div>
  );
}

export default function PublicBusinessPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--bg-app)] p-8 text-center text-sm text-[var(--text-secondary)]">Loading venue...</div>}>
      <PublicBusinessContent />
    </Suspense>
  );
}
