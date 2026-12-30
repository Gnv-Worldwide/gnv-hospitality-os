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
import { RoomGalleryModal } from '@/components/customer/RoomGalleryModal';
import { GuestRegistrationFormSection } from '@/components/booking/GuestRegistrationFormSection';
import { BrandLogo } from '@/components/ui/BrandLogo';
import {
  createEmptyGuestRegistrationValue,
  GuestRegistrationConfig,
  GuestRegistrationFormValue,
} from '@/lib/domain/guest-registration-types';
import { formatMoney } from '@/lib/utils/format';

interface RoomItem {
  id: string;
  branchId: string;
  roomNumber: string;
  roomName?: string;
  floor: string;
  categoryName: string;
  bedType?: string;
  maxOccupancy: number;
  amenities: string[];
  facilities?: string[];
  primaryImageUrl?: string;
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
  availabilityStatus?: 'AVAILABLE_TODAY' | 'NOT_AVAILABLE_TODAY' | 'SOLD_OUT' | 'COMING_SOON';
  availabilityLabel?: string;
  canOrder?: boolean;
  mealPeriods?: string[];
  country_of_origin?: string;
  preparation_method?: string;
  meat_fish_type?: string;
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
    branchUnavailable?: boolean;
    requestedBranchStatus?: string | null;
    requestedBranchClosedReason?: string | null;
    rooms: RoomItem[];
    menuItems: MenuItem[];
    tables: Array<{ id: string; table_number: string; zone: string }>;
    reviews: Array<{ id: string; rating: number; comment: string; customer_name: string; created_at: string }>;
    menuScheduleContext?: {
      localClock: { localDate: string; weekdayName: string; currentHHmm: string; timezone: string };
      mealPeriods: Array<{ period_key: string; name: string; start_time: string; end_time: string; is_24_hours: number }>;
      activeOverride?: { title: string; override_date: string; notes?: string } | null;
    };
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [activeTab, setActiveTab] = useState<'menu' | 'rooms' | 'reviews'>('menu');
  const [deptFilter, setDeptFilter] = useState<'all' | 'food' | 'drinks' | 'service'>('all');
  const [mealPeriodFilter, setMealPeriodFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [menuSearch, setMenuSearch] = useState('');

  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const [checkIn, setCheckIn] = useState(today);
  const [checkOut, setCheckOut] = useState(tomorrow);
  const [selectedBranchId, setSelectedBranchId] = useState(qrBranchId);

  // Room booking modal state
  const [bookingRoom, setBookingRoom] = useState<RoomItem | null>(null);
  const [galleryRoom, setGalleryRoom] = useState<RoomItem | null>(null);
  const [guestForm, setGuestForm] = useState<GuestRegistrationFormValue>(() => createEmptyGuestRegistrationValue());
  const [guestFieldErrors, setGuestFieldErrors] = useState<Record<string, string>>({});
  const [bookingModalError, setBookingModalError] = useState<string | null>(null);
  const [returningBanner, setReturningBanner] = useState<string | null>(null);
  const [paymentMethod, setPaymentMethod] = useState('paystack');
  const [bookingStatus, setBookingStatus] = useState<{ ok?: boolean; message: string } | null>(null);
  const [gatewaySession, setGatewaySession] = useState<PendingGatewaySession | null>(null);

  // QR guest express checkout state
  const [qrGuestName, setQrGuestName] = useState('');
  const [qrOrderTypeState, setQrOrderTypeState] = useState<'dine_in' | 'room_service'>(qrOrderType || 'dine_in');
  const [qrTableLabel, setQrTableLabel] = useState(qrLabel);
  const [qrInstructions, setQrInstructions] = useState('');
  const [qrPayMethod, setQrPayMethod] = useState<'cash' | 'paystack'>('cash');
  const [orderFeedback, setOrderFeedback] = useState<{ ok?: boolean; message: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadBusiness = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setNotFound(false);
    try {
      const qs = new URLSearchParams();
      if (checkIn && checkOut) {
        qs.set('checkIn', checkIn);
        qs.set('checkOut', checkOut);
      }
      if (selectedBranchId) qs.set('branchId', selectedBranchId);
      const res = await fetch(`/api/public/businesses/${slug}?${qs.toString()}`);
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        if (res.status === 404) {
          setNotFound(true);
          setData(null);
        } else {
          setLoadError(errJson.error || `Unable to load menu right now (HTTP ${res.status}).`);
        }
        return;
      }
      const json = await res.json();
      setData(json);
      recordViewedBusiness(slug);
      if (!selectedBranchId && json.activeBranchId) {
        setSelectedBranchId(json.activeBranchId);
      }
      if (!qrToken && json.rooms?.length > 0 && json.menuItems?.length === 0 && searchParams.get('tab') === 'rooms') {
        setActiveTab('rooms');
      }
    } catch {
      setLoadError('Network error while loading the menu. Please check your connection and retry.');
    } finally {
      setLoading(false);
    }
  }, [slug, checkIn, checkOut, selectedBranchId, qrToken, searchParams, recordViewedBusiness]);

  useEffect(() => {
    loadBusiness();
  }, [loadBusiness]);

  useEffect(() => {
    if (!qrToken) return;
    const returnedRef = (
      searchParams.get('gatewayRef') ||
      searchParams.get('trxref') ||
      searchParams.get('reference') ||
      ''
    ).trim();
    if (!returnedRef) return;

    let orderId = (searchParams.get('orderId') || '').trim();
    if (!orderId && typeof window !== 'undefined') {
      try {
        const stored = sessionStorage.getItem(`hos_qr_pay_${returnedRef}`);
        if (stored) orderId = String(JSON.parse(stored).orderId || '');
      } catch {
        // ignore storage errors
      }
    }
    if (!orderId) return;

    (async () => {
      const res = await fetch('/api/public/qr/order/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ qrToken, orderId, gatewayRef: returnedRef }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.verified) {
        setOrderFeedback({
          ok: true,
          message: `QR Order ${json.entityRef || ''} paid & verified! Receipt: ${json.receiptNumber || returnedRef}.`,
        });
      } else {
        setOrderFeedback({
          ok: false,
          message: json.error || 'Could not confirm Paystack payment for this QR order yet.',
        });
      }
      if (typeof window !== 'undefined') {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.delete('gatewayRef');
        nextUrl.searchParams.delete('trxref');
        nextUrl.searchParams.delete('reference');
        nextUrl.searchParams.delete('orderId');
        router.replace(nextUrl.pathname + nextUrl.search);
      }
    })();
  }, [qrToken, router, searchParams]);

  useEffect(() => {
    fetch('/api/auth/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((meJson) => {
        if (!meJson?.user || meJson.user.portalType !== 'customer') return null;
        return fetch('/api/customer/profile').then((r) => (r.ok ? r.json() : null));
      })
      .then((pJson) => {
        if (!pJson?.user) return;
        const c = pJson.customer || {};
        setGuestForm((prev) => ({
          ...prev,
          fullName: prev.fullName || String(c.full_name || pJson.user.full_name || ''),
          phone: prev.phone || String(c.phone || pJson.user.phone || ''),
          email: prev.email || String(c.email || pJson.user.email || ''),
          address: prev.address || String(c.address || ''),
          city: prev.city || String(c.city || ''),
          stateRegion: prev.stateRegion || String(c.state_region || ''),
          country: prev.country || String(c.country || ''),
          nationality: prev.nationality || String(c.nationality || ''),
          dateOfBirth: prev.dateOfBirth || String(c.date_of_birth || ''),
          gender: prev.gender || String(c.gender || ''),
        }));
        setReturningBanner(
          `Signed in as returning guest ${c.full_name || pJson.user.full_name}. Verify or edit your details below.`
        );
      })
      .catch(() => {});
  }, []);

  const currency = String(data?.business?.currency || 'NGN');
  const taxRate = Number(data?.business?.taxRate || 0);
  const serviceRate = Number(data?.business?.serviceChargeRate || 0);
  const activeBranch = data?.branches.find((b) => b.id === data.activeBranchId) || data?.branches[0];

  const bizMeta: CartBusinessMeta | null = useMemo(() => {
    if (!data || data.branchUnavailable || !data.activeBranchId) return null;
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

  const isSameCartBiz = Boolean(
    cartBiz &&
      bizMeta &&
      cartBiz.businessId === bizMeta.businessId &&
      (!cartBiz.branchId || !bizMeta.branchId || cartBiz.branchId === bizMeta.branchId)
  );
  const visibleCartItems = isSameCartBiz ? cartItems : [];
  const visibleCartCount = isSameCartBiz ? totalCount : 0;

  const handleBranchChange = useCallback(
    (nextBranchId: string) => {
      if (
        nextBranchId &&
        cartBiz &&
        data?.business?.id &&
        cartBiz.businessId === String(data.business.id) &&
        cartBiz.branchId &&
        cartBiz.branchId !== nextBranchId &&
        cartItems.length > 0
      ) {
        clearCart();
        setOrderFeedback({
          ok: true,
          message: 'Cart cleared because you switched to another branch location.',
        });
      }
      setSelectedBranchId(nextBranchId);
    },
    [cartBiz, data?.business?.id, cartItems.length, clearCart]
  );

  const nights = useMemo(() => {
    const s = new Date(`${checkIn}T00:00:00Z`).getTime();
    const e = new Date(`${checkOut}T00:00:00Z`).getTime();
    return Math.max(1, Math.round((e - s) / 86_400_000));
  }, [checkIn, checkOut]);

  const matchesDeptFilter = (item: MenuItem, filter: 'all' | 'food' | 'drinks' | 'service') => {
    if (filter === 'food') return item.department_type === 'kitchen' || item.product_type === 'prepared_food';
    if (filter === 'drinks') return item.department_type === 'bar' || item.product_type === 'beverage';
    if (filter === 'service') return item.department_type === 'reception' || item.product_type === 'service';
    return true;
  };

  const filteredMenu = useMemo(() => {
    const items = data?.menuItems || [];
    return items.filter((item) => {
      if (!matchesDeptFilter(item, deptFilter)) return false;
      if (categoryFilter !== 'All' && (item.category_name || 'Dishes') !== categoryFilter) return false;
      if (mealPeriodFilter !== 'all' && !(item.mealPeriods || []).includes(mealPeriodFilter) && !(item.mealPeriods || []).includes('all_day')) return false;
      if (menuSearch.trim()) {
        const hay = `${item.name} ${item.description} ${item.category_name} ${item.department_name} ${item.country_of_origin || ''} ${item.meat_fish_type || ''}`.toLowerCase();
        if (!hay.includes(menuSearch.trim().toLowerCase())) return false;
      }
      return true;
    });
  }, [data?.menuItems, deptFilter, categoryFilter, mealPeriodFilter, menuSearch]);

  const menuCategories = useMemo(() => {
    const items = data?.menuItems || [];
    const scoped = items.filter((item) => matchesDeptFilter(item, deptFilter));
    return ['All', ...Array.from(new Set(scoped.map((i) => i.category_name || 'Dishes')))];
  }, [data?.menuItems, deptFilter]);

  const handleBookRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bookingRoom || !data) return;
    setSubmitting(true);
    setBookingStatus(null);
    setBookingModalError(null);
    setGuestFieldErrors({});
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
          guestName: guestForm.fullName,
          guestPhone: guestForm.phone,
          guestEmail: guestForm.email,
          guestAddress: guestForm.address,
          guestCity: guestForm.city,
          guestStateRegion: guestForm.stateRegion,
          guestCountry: guestForm.country,
          guestNationality: guestForm.nationality,
          guestDateOfBirth: guestForm.dateOfBirth,
          guestGender: guestForm.gender,
          idType: guestForm.idType,
          idNumber: guestForm.idNumber,
          idIssuingCountry: guestForm.idIssuingCountry,
          idExpiryDate: guestForm.idExpiryDate,
          idDocumentDataUrl: guestForm.idDocumentDataUrl,
          privacyConsent: guestForm.privacyConsent,
          paymentMethod,
        }),
      });
      const json = await res.json();
      if (res.status === 401) {
        router.push(`/login?next=/b/${slug}`);
        return;
      }
      if (!res.ok) {
        setGuestFieldErrors(json.fieldErrors || {});
        setBookingModalError(json.error || 'Booking failed');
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
          provider: 'paystack',
          gatewayRef: json.paymentGateway.reference,
          mode: json.paymentGateway.mode,
          authorizationUrl: json.paymentGateway.authorizationUrl,
          requiresExternalRedirect: json.paymentGateway.requiresExternalRedirect,
          instructions: json.paymentGateway.instructions,
        });
      } else {
        setBookingStatus({
          ok: true,
          message: `Reservation ${json.bookingRef} confirmed! Total: ${formatMoney(json.totalAmount, currency)}.`,
        });
      }
      loadBusiness();
    } catch {
      setBookingModalError('Network error while submitting reservation. Please check your connection and retry.');
      setBookingStatus({ ok: false, message: 'Network error while submitting reservation.' });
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
          paymentMethod: qrPayMethod,
          payNow: qrPayMethod === 'paystack',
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
      clearCart();
      setQrInstructions('');
      if (json.requiresPaymentVerification && json.paymentGateway) {
        if (typeof window !== 'undefined' && json.orderId) {
          try {
            sessionStorage.setItem(
              `hos_qr_pay_${json.paymentGateway.reference}`,
              JSON.stringify({
                orderId: json.orderId,
                orderRef: json.orderRef,
                amount: json.totalAmount,
              })
            );
          } catch {
            // ignore storage limits
          }
        }
        setGatewaySession({
          orderId: json.orderId,
          qrToken,
          entityRef: json.orderRef,
          businessName: String(data.business.name),
          amount: json.totalAmount,
          currency,
          provider: 'paystack',
          gatewayRef: json.paymentGateway.reference,
          mode: json.paymentGateway.mode,
          authorizationUrl: json.paymentGateway.authorizationUrl,
          requiresExternalRedirect: json.paymentGateway.requiresExternalRedirect,
          instructions: json.paymentGateway.instructions,
        });
      } else {
        setOrderFeedback({
          ok: true,
          message: `QR Order ${json.orderRef} submitted cleanly and routed to ${routedNames}!`,
        });
      }
    } catch {
      setOrderFeedback({ ok: false, message: 'Network error while submitting QR order. Please try again.' });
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

  if (loadError && !data) {
    return (
      <div className="min-h-screen bg-[var(--bg-app)] p-8 flex flex-col items-center justify-center text-center space-y-4">
        <div className="text-lg font-bold text-amber-400">Unable to Load Menu</div>
        <p className="text-sm text-[var(--text-secondary)] max-w-md">{loadError}</p>
        <button
          type="button"
          onClick={loadBusiness}
          className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2 text-sm font-semibold"
        >
          Retry
        </button>
      </div>
    );
  }

  if (notFound || !data) {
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
  const brandPrimary = String(biz.brandPrimaryColor || '#0284c7');
  const brandAccent = String(biz.brandAccentColor || '#10b981');
  const socialLinks = (biz.socialLinks || {}) as Record<string, string>;
  const showPoweredBy = biz.showPoweredByFooter !== false;
  const scheduleCtx = data.menuScheduleContext;

  return (
    <div
      className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] pb-24"
      style={
        {
          '--brand-primary': brandPrimary,
          '--brand-accent': brandAccent,
        } as React.CSSProperties
      }
    >
      {/* White-Label Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 backdrop-blur-md px-4 sm:px-6 h-16 flex items-center justify-between">
        <div className="flex items-center gap-3 min-w-0">
          {biz.logoUrl ? (
            <img src={String(biz.logoUrl)} alt={String(biz.name)} className="w-8 h-8 rounded-lg object-cover border border-[var(--border-subtle)] shrink-0" />
          ) : null}
          <div className="truncate font-bold text-sm sm:text-base">{String(biz.name)}</div>
          {!qrToken && (
            <Link href="/customer" className="hidden md:inline-flex items-center gap-1 text-xs text-[var(--text-secondary)] hover:text-sky-400 pl-2">
              <ArrowLeft className="w-3.5 h-3.5" /> Marketplace
            </Link>
          )}
        </div>
        <div className="flex items-center gap-2.5 text-xs sm:text-sm">
          <Link
            href="/customer?tab=cart"
            style={{ backgroundColor: brandPrimary }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-white font-semibold"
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
                  onChange={(e) => handleBranchChange(e.target.value)}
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

        {data.branchUnavailable && (
          <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4 flex flex-wrap items-center justify-between gap-3 text-sm">
            <div>
              <div className="font-bold text-amber-300">
                {data.requestedBranchStatus === 'temporarily_closed'
                  ? 'This branch is temporarily closed'
                  : 'This branch is currently unavailable for ordering or bookings'}
              </div>
              <div className="text-xs text-[var(--text-secondary)] mt-0.5">
                {data.requestedBranchClosedReason ||
                  'Please choose an open branch below or check back later.'}
              </div>
            </div>
            {data.branches.length > 0 && (
              <button
                type="button"
                onClick={() => handleBranchChange(data.branches[0].id)}
                className="rounded-xl bg-amber-500 text-slate-950 font-semibold px-3 py-1.5 text-xs"
              >
                Switch to {data.branches[0].name}
              </button>
            )}
          </div>
        )}

        {scheduleCtx?.activeOverride && (
          <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-amber-400" />
              <span className="font-bold text-amber-300">
                Special Menu Active Today ({scheduleCtx.activeOverride.override_date}): {scheduleCtx.activeOverride.title}
              </span>
            </div>
            <span className="text-[var(--text-secondary)]">
              {scheduleCtx.localClock.weekdayName} • {scheduleCtx.localClock.currentHHmm}
            </span>
          </div>
        )}

        {qrToken && !data.branchUnavailable && (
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
          {(data.rooms.length > 0 ||
            !['Restaurants', 'Bars & Clubs', 'Lounges'].includes(String(biz.category || ''))) && (
            <button
              type="button"
              onClick={() => setActiveTab('rooms')}
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold ${
                activeTab === 'rooms' ? 'bg-sky-600 text-white' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]'
              }`}
            >
              <BedDouble className="w-4 h-4" /> Hotel Rooms ({data.rooms.length})
            </button>
          )}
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

                {/* Category & Meal Period Pills */}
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
                  {scheduleCtx?.mealPeriods && scheduleCtx.mealPeriods.length > 0 && (
                    <>
                      <span className="text-[11px] text-[var(--text-secondary)] px-1 self-center">|</span>
                      <button
                        type="button"
                        onClick={() => setMealPeriodFilter('all')}
                        className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                          mealPeriodFilter === 'all' ? 'bg-sky-500/15 text-sky-400 border-sky-500/40' : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                        }`}
                      >
                        All Periods
                      </button>
                      {scheduleCtx.mealPeriods.map((mp) => (
                        <button
                          key={mp.period_key}
                          type="button"
                          onClick={() => setMealPeriodFilter(mp.period_key)}
                          className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                            mealPeriodFilter === mp.period_key ? 'bg-sky-500/15 text-sky-400 border-sky-500/40' : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {mp.name}
                        </button>
                      ))}
                    </>
                  )}
                </div>
              </div>

              {loadError && data && (
                <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4 flex items-center justify-between gap-3 text-xs">
                  <span className="text-amber-300">{loadError}</span>
                  <button
                    type="button"
                    onClick={loadBusiness}
                    className="rounded-lg bg-amber-500 text-slate-950 px-3 py-1 font-semibold shrink-0"
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* Product Cards */}
              {filteredMenu.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-10 text-center space-y-3 text-sm text-[var(--text-secondary)]">
                  <div>
                    {(data.menuItems || []).length === 0
                      ? 'This business has not published its menu yet. Please check back later.'
                      : 'No menu items match this filter.'}
                  </div>
                  {(data.menuItems || []).length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setDeptFilter('all');
                        setCategoryFilter('All');
                        setMealPeriodFilter('all');
                        setMenuSearch('');
                      }}
                      className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-semibold text-sky-400 hover:bg-[var(--bg-surface)]"
                    >
                      Reset Filters
                    </button>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {filteredMenu.map((item) => {
                    const qty = visibleCartItems.find((c) => c.product.id === item.id)?.quantity || 0;
                    const availStatus = item.availabilityStatus || 'AVAILABLE_TODAY';
                    const isOrderable = item.canOrder !== false && availStatus === 'AVAILABLE_TODAY';
                    const statusBadgeStyle =
                      availStatus === 'AVAILABLE_TODAY'
                        ? 'text-emerald-400'
                        : availStatus === 'SOLD_OUT'
                          ? 'text-rose-400'
                          : availStatus === 'COMING_SOON'
                            ? 'text-amber-400'
                            : 'text-slate-400';
                    return (
                      <div
                        key={item.id}
                        className={`rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden flex flex-col justify-between transition ${
                          isOrderable ? 'hover:border-sky-500/40' : 'opacity-75'
                        }`}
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
                              <span className="inline-flex items-center gap-1 font-medium" style={{ color: brandPrimary }}>
                                {item.department_type === 'bar' ? (
                                  <Wine className="w-3 h-3" />
                                ) : (
                                  <UtensilsCrossed className="w-3 h-3" />
                                )}
                                {item.department_name}
                              </span>
                              <span className={`font-bold uppercase text-[10px] ${statusBadgeStyle}`}>
                                {item.availabilityLabel || 'AVAILABLE TODAY'}
                              </span>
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

                          {!isOrderable || data.branchUnavailable || !bizMeta ? (
                            <span className="px-3 py-1.5 rounded-xl bg-[var(--bg-elevated)] text-[11px] font-semibold text-[var(--text-secondary)]">
                              {data.branchUnavailable ? 'Branch Unavailable' : item.availabilityLabel || 'Unavailable'}
                            </span>
                          ) : qty === 0 ? (
                            <button
                              type="button"
                              onClick={() => bizMeta && addToCart(bizMeta, item, 1)}
                              style={{ backgroundColor: brandPrimary }}
                              className="inline-flex items-center gap-1.5 rounded-xl hover:opacity-90 text-white px-3.5 py-2 text-xs font-semibold"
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
                        disabled={Boolean(data.branchUnavailable)}
                        onChange={(e) => setQrGuestName(e.target.value)}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 disabled:opacity-50"
                      />
                      <select
                        value={qrOrderTypeState}
                        disabled={Boolean(data.branchUnavailable)}
                        onChange={(e) => setQrOrderTypeState(e.target.value as 'dine_in' | 'room_service')}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 disabled:opacity-50"
                      >
                        <option value="dine_in">Dine-In (Table QR)</option>
                        <option value="room_service">Room Service (Room QR)</option>
                      </select>
                      <input
                        placeholder="Table / Room Label"
                        value={qrTableLabel}
                        disabled={Boolean(data.branchUnavailable)}
                        onChange={(e) => setQrTableLabel(e.target.value)}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 disabled:opacity-50"
                      />
                      <input
                        placeholder="Special instructions..."
                        value={qrInstructions}
                        disabled={Boolean(data.branchUnavailable)}
                        onChange={(e) => setQrInstructions(e.target.value)}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 disabled:opacity-50"
                      />
                      <select
                        value={qrPayMethod}
                        disabled={Boolean(data.branchUnavailable)}
                        onChange={(e) => setQrPayMethod(e.target.value as 'cash' | 'paystack')}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 disabled:opacity-50"
                      >
                        <option value="cash">Pay at Venue / Later</option>
                        <option value="paystack">Pay Online with Paystack Now</option>
                      </select>
                      <button
                        type="button"
                        disabled={submitting || Boolean(data.branchUnavailable)}
                        onClick={handleQrSubmitOrder}
                        className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-700 disabled:text-slate-400 text-white py-2.5 text-sm font-semibold"
                      >
                        {data.branchUnavailable
                          ? 'Branch Unavailable'
                          : submitting
                            ? 'Routing QR Order...'
                            : qrPayMethod === 'paystack'
                              ? 'Submit & Pay with Paystack'
                              : 'Submit QR Order Now'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={Boolean(data.branchUnavailable)}
                      onClick={() => router.push('/customer?tab=cart')}
                      className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-700 disabled:text-slate-400 text-white py-3 text-sm font-semibold"
                    >
                      {data.branchUnavailable ? 'Branch Unavailable' : <>Proceed to Checkout <ArrowRight className="w-4 h-4" /></>}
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
                        <div className="relative group">
                          <img
                            src={resolveRoomImage(rm.images, rm.categoryName)}
                            alt={`Room ${rm.roomNumber}`}
                            loading="lazy"
                            decoding="async"
                            onError={(e) => {
                              (e.currentTarget as HTMLImageElement).src = '/images/room-suite.svg';
                            }}
                            onClick={() => setGalleryRoom(rm)}
                            className="w-full h-44 object-cover cursor-pointer"
                          />
                          {rm.images.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setGalleryRoom(rm)}
                              className="absolute bottom-2 right-2 px-2.5 py-1 rounded-lg bg-black/70 text-white text-[11px] font-semibold hover:bg-black"
                            >
                              View Gallery ({rm.images.length})
                            </button>
                          )}
                        </div>
                        {rm.images.length > 1 && (
                          <div className="flex gap-1.5 px-3 pt-2 overflow-x-auto">
                            {rm.images.slice(0, 4).map((url, idx) => (
                              <button
                                key={`${url}-${idx}`}
                                type="button"
                                onClick={() => setGalleryRoom(rm)}
                                className="shrink-0 rounded border border-[var(--border-subtle)] overflow-hidden"
                              >
                                <img
                                  src={url}
                                  alt={`Room ${rm.roomNumber} preview ${idx + 1}`}
                                  loading="lazy"
                                  decoding="async"
                                  onError={(e) => {
                                    (e.currentTarget as HTMLImageElement).src = '/images/room-suite.svg';
                                  }}
                                  className="w-12 h-9 object-cover"
                                />
                              </button>
                            ))}
                          </div>
                        )}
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
                            Room {rm.roomNumber}{rm.roomName ? ` — ${rm.roomName}` : ''}{' '}
                            <span className="text-xs font-normal text-[var(--text-secondary)]">
                              • Max {rm.maxOccupancy} guests{rm.bedType ? ` • ${rm.bedType}` : ''}
                            </span>
                          </h3>
                          <p className="text-xs text-[var(--text-secondary)]">{rm.description}</p>
                          <div className="flex flex-wrap gap-1.5">
                            {(rm.facilities || rm.amenities).map((am) => (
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
                          disabled={!rm.availableForDates || Boolean(data.branchUnavailable)}
                          onClick={() => setBookingRoom(rm)}
                          className="rounded-xl bg-sky-600 hover:bg-sky-500 disabled:bg-slate-700 disabled:text-slate-400 text-white px-4 py-2 text-xs font-semibold transition"
                        >
                          {data.branchUnavailable ? 'Unavailable' : rm.availableForDates ? 'Reserve Room' : 'Unavailable'}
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
      {visibleCartCount > 0 && !qrToken && !data.branchUnavailable && (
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
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-4" onClick={() => setBookingRoom(null)}>
          <form
            onSubmit={handleBookRoom}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-6 space-y-4 shadow-2xl"
          >
            <div>
              {bookingRoom.images.length > 0 && (
                <div className="mb-3 rounded-xl overflow-hidden border border-[var(--border-subtle)]">
                  <img
                    src={resolveRoomImage(bookingRoom.images, bookingRoom.categoryName)}
                    alt={`Room ${bookingRoom.roomNumber}`}
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).src = '/images/room-suite.svg';
                    }}
                    className="w-full h-36 object-cover"
                  />
                </div>
              )}
              <h3 className="text-lg font-bold">
                Reserve Room {bookingRoom.roomNumber}{bookingRoom.roomName ? ` — ${bookingRoom.roomName}` : ''} ({bookingRoom.categoryName})
              </h3>
              <p className="text-xs text-[var(--text-secondary)]">
                {checkIn} → {checkOut} ({nights} night{nights > 1 ? 's' : ''}) • Total est.:{' '}
                <strong>{formatMoney(nights * bookingRoom.pricePerNight, currency)}</strong>
              </p>
            </div>

            {bookingModalError && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {bookingModalError}
              </div>
            )}

            <GuestRegistrationFormSection
              value={guestForm}
              onChange={setGuestForm}
              config={(data?.business?.guestRegistrationConfig as GuestRegistrationConfig | undefined) || null}
              stage="booking"
              checkInDate={checkIn}
              fieldErrors={guestFieldErrors}
              returningBanner={returningBanner}
            />

            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Payment Method</label>
              <select
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value)}
                className="w-full min-h-[44px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-sm sm:text-xs"
              >
                <option value="paystack">Paystack Online</option>
                <option value="bank_transfer">Bank Transfer</option>
                <option value="cash">Pay at Reception</option>
              </select>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setBookingRoom(null)}
                className="px-4 py-2.5 min-h-[44px] rounded-xl border border-[var(--border-subtle)] text-xs font-medium"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2.5 min-h-[44px] rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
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
            if (gatewaySession.qrToken) {
              setOrderFeedback({
                ok: true,
                message: `QR Order ${gatewaySession.entityRef} paid & verified! Receipt: ${receiptNo}.`,
              });
            } else {
              setBookingStatus({
                ok: true,
                message: `Reservation ${gatewaySession.entityRef} confirmed and paid! Receipt: ${receiptNo}.`,
              });
            }
            setGatewaySession(null);
            loadBusiness();
          }}
          onClose={() => {
            if (gatewaySession.qrToken) {
              setOrderFeedback({
                ok: true,
                message: `QR Order ${gatewaySession.entityRef} sent to kitchen/bar. You can pay at your table/bar.`,
              });
            } else {
              setBookingStatus({
                ok: true,
                message: `Reservation ${gatewaySession.entityRef} confirmed! Complete payment at Reception or via My Bookings.`,
              });
            }
            setGatewaySession(null);
          }}
        />
      )}

      {galleryRoom && (
        <RoomGalleryModal
          room={{
            roomNumber: galleryRoom.roomNumber,
            roomName: galleryRoom.roomName,
            categoryName: galleryRoom.categoryName,
            bedType: galleryRoom.bedType,
            maxOccupancy: galleryRoom.maxOccupancy,
            pricePerNight: galleryRoom.pricePerNight,
            currency,
            description: galleryRoom.description,
            facilities: galleryRoom.facilities || galleryRoom.amenities,
            images: galleryRoom.images,
            available: galleryRoom.availableForDates && !data.branchUnavailable,
            onReserve: () => setBookingRoom(galleryRoom),
          }}
          onClose={() => setGalleryRoom(null)}
        />
      )}

      <footer className="max-w-7xl mx-auto px-4 sm:px-6 pt-8 pb-6 border-t border-[var(--border-subtle)] mt-12 flex flex-wrap items-center justify-between gap-4 text-xs text-[var(--text-secondary)]">
        <div>
          <strong className="text-[var(--text-primary)]">{String(biz.name)}</strong>
          {biz.phone ? ` • ${String(biz.phone)}` : ''}
          {socialLinks.instagram ? ` • IG: ${socialLinks.instagram}` : ''}
          {socialLinks.whatsapp ? ` • WhatsApp: ${socialLinks.whatsapp}` : ''}
        </div>
        {showPoweredBy && (
          <div className="inline-flex items-center gap-2 text-[11px] opacity-85">
            <BrandLogo variant="icon" size="xs" />
            <span>Powered by GNV Hospitality OS • © {Math.max(2027, new Date().getFullYear())} GNV Worldwide. All Rights Reserved.</span>
          </div>
        )}
      </footer>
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
