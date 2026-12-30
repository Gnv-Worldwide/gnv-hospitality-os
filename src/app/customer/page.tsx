'use client';

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  BedDouble,
  Bell,
  Building2,
  Calendar,
  CalendarCheck,
  Compass,
  CreditCard,
  Flame,
  Home,
  MapPin,
  Minus,
  Plus,
  Printer,
  RefreshCw,
  Search,
  ShoppingBag,
  ShoppingCart,
  Sparkles,
  Star,
  User,
  UtensilsCrossed,
  Wine,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { RoomGalleryModal } from '@/components/customer/RoomGalleryModal';
import { BrandLoadingScreen } from '@/components/ui/BrandLoadingScreen';
import { PanelSkeleton } from '@/components/ui/PanelSkeleton';
import { subscribeRealtimeChannels } from '@/lib/events/realtime-client';
import { checkClientAuthMe } from '@/lib/auth/client-session';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';
import {
  CartBusinessMeta,
  resolveMenuImage,
  resolveRoomImage,
  useCustomerCart,
} from '@/components/customer/CartContext';
import type { PendingGatewaySession } from '@/components/customer/PaymentVerificationModal';

const BusinessDirectory = dynamic(() => import('@/components/public/BusinessDirectory').then((m) => m.BusinessDirectory), { loading: () => <PanelSkeleton /> });
const CustomerCheckoutPanel = dynamic(() => import('@/components/customer/CustomerCheckoutPanel').then((m) => m.CustomerCheckoutPanel), { loading: () => <PanelSkeleton /> });
const PaymentVerificationModal = dynamic(() => import('@/components/customer/PaymentVerificationModal').then((m) => m.PaymentVerificationModal));
const DeviceSessionsPanel = dynamic(() => import('@/components/ui/DeviceSessionsPanel').then((m) => m.DeviceSessionsPanel), { loading: () => <PanelSkeleton /> });
import { OrderTrackingTimeline, DeliveryTrackingInfo, OrderEtaHistoryItem } from '@/components/customer/OrderTrackingTimeline';
const GuestRegistrationFormSection = dynamic(() => import('@/components/booking/GuestRegistrationFormSection').then((m) => m.GuestRegistrationFormSection), { loading: () => <PanelSkeleton /> });
import {
  createEmptyGuestRegistrationValue,
  GuestRegistrationConfig,
  GuestRegistrationFormValue,
} from '@/lib/domain/guest-registration-types';
import { formatMoney } from '@/lib/utils/format';

interface MarketplaceBusiness {
  id: string;
  slug: string;
  name: string;
  category: string;
  currency: string;
  taxRate: number;
  serviceChargeRate: number;
  supportsDelivery: boolean;
  deliveryFee: number;
  logoUrl: string;
  coverUrl: string;
  description: string;
  phone: string;
  operatingHours: string;
  services: string[];
  ratingAvg: number;
  reviewCount: number;
  primaryBranchId: string;
  branchName: string;
  address: string;
  city: string;
  state: string;
  minRoomPrice: number | null;
  minMenuPrice: number | null;
  availableRoomsCount: number;
  guestRegistrationConfig?: GuestRegistrationConfig;
}

interface MarketplaceProduct {
  id: string;
  business_id: string;
  branch_id: string;
  department_id: string;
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
  department_name: string;
  department_type: string;
  business_name: string;
  business_slug: string;
  currency: string;
  tax_rate: number;
  service_charge_rate: number;
  supports_delivery: number;
  delivery_fee: number;
  branch_name: string;
  city: string;
}

interface MarketplaceRoom {
  id: string;
  businessId: string;
  businessName: string;
  businessSlug: string;
  branchId: string;
  branchName: string;
  city: string;
  state: string;
  roomNumber: string;
  roomName?: string;
  categoryName: string;
  bedType?: string;
  maxOccupancy: number;
  amenities: string[];
  facilities?: string[];
  images: string[];
  pricePerNight: number;
  currency: string;
  taxRate: number;
  serviceChargeRate: number;
  description: string;
  status: string;
}

interface BookingRow {
  id: string;
  booking_ref: string;
  business_id: string;
  business_name: string;
  business_slug: string;
  branch_id: string;
  branch_name: string;
  branch_address: string;
  room_id: string;
  room_number: string;
  room_category: string;
  roomImages?: string[];
  check_in_date: string;
  check_out_date: string;
  nights: number;
  total_amount: number;
  amount_paid: number;
  balance_due: number;
  currency: string;
  status: string;
  created_at: string;
}

interface OrderRow {
  id: string;
  order_ref: string;
  business_id: string;
  business_name: string;
  business_slug: string;
  branch_id: string;
  branch_name: string;
  currency: string;
  tax_rate: number;
  service_charge_rate: number;
  supports_delivery: number;
  business_delivery_fee: number;
  order_type: string;
  table_or_room_label: string;
  delivery_address?: string;
  delivery_fee?: number;
  special_instructions?: string;
  subtotal: number;
  tax_amount: number;
  service_charge: number;
  total_amount: number;
  amount_paid: number;
  payment_status: string;
  payment_choice?: string;
  status: string;
  effectiveStatus?: string;
  estimated_prep_minutes?: number | null;
  estimated_ready_at?: string | null;
  estimated_delivery_at?: string | null;
  rejection_reason?: string;
  created_at: string;
  etaHistory?: OrderEtaHistoryItem[];
  delivery?: DeliveryTrackingInfo | null;
  customerNotifications?: Array<{ id: string; title: string; message: string; created_at: string }>;
  departmentQueues: Array<{
    id: string;
    department_id: string;
    department_name: string;
    department_type: string;
    status: string;
    subtotal: number;
  }>;
  items: Array<{
    id: string;
    product_id: string;
    product_name: string;
    quantity: number;
    serving_unit: string;
    unit_price: number;
    line_total: number;
    status: string;
    image_url?: string;
    is_available?: number;
    department_id?: string;
    department_name?: string;
    department_type?: string;
  }>;
}

const ORDER_TRACK_STEPS = [
  { key: 'received', label: 'Submitted' },
  { key: 'awaiting', label: 'Awaiting' },
  { key: 'accepted', label: 'Accepted' },
  { key: 'preparing', label: 'Preparing' },
  { key: 'ready', label: 'Ready' },
  { key: 'out_for_delivery', label: 'Out for Delivery' },
  { key: 'served', label: 'Served' },
  { key: 'completed', label: 'Completed' },
];

function getStepIndex(order: OrderRow): number {
  const st = order.effectiveStatus || order.status;
  if (st === 'cancelled') return -1;
  if (st === 'received') return 1; // Submitted + Awaiting confirmation
  if (st === 'accepted') return 2;
  if (st === 'preparing') return 3;
  if (st === 'ready') return 4;
  if (st === 'out_for_delivery') return 5;
  if (st === 'served') return 6;
  if (st === 'completed') return 7;
  return 0;
}

function toBizMeta(p: MarketplaceProduct): CartBusinessMeta {
  return {
    businessId: p.business_id,
    businessSlug: p.business_slug,
    businessName: p.business_name,
    branchId: p.branch_id,
    branchName: p.branch_name,
    currency: p.currency || 'NGN',
    taxRate: Number(p.tax_rate || 0),
    serviceChargeRate: Number(p.service_charge_rate || 0),
    supportsDelivery: Number(p.supports_delivery ?? 1) === 1,
    deliveryFee: Number(p.delivery_fee ?? 0),
  };
}

function CustomerPortalContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialTab = searchParams.get('tab') || 'home';
  const [activeTab, setActiveTab] = useState(initialTab);

  const {
    items: cartItems,
    totalCount: cartCount,
    business: cartBiz,
    subtotal: cartSubtotal,
    recentlyViewed,
    addToCart,
    updateQuantity,
    setCartItemsForBusiness,
  } = useCustomerCart();

  const [user, setUser] = useState<{ fullName: string; email: string } | null>(null);
  const [bookings, setBookings] = useState<BookingRow[]>([]);
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [notifications, setNotifications] = useState<
    Array<{ id: string; title: string; message: string; is_read: number; created_at: string }>
  >([]);
  const [marketplace, setMarketplace] = useState<{
    businesses: MarketplaceBusiness[];
    featuredHotels: MarketplaceBusiness[];
    featuredRestaurants: MarketplaceBusiness[];
    featuredBarsLounges: MarketplaceBusiness[];
    availableRooms: MarketplaceRoom[];
    popularFood: MarketplaceProduct[];
    popularDrinks: MarketplaceProduct[];
    specialOffers: MarketplaceProduct[];
    allFoods: MarketplaceProduct[];
    allDrinks: MarketplaceProduct[];
    foodCategories: string[];
    drinkCategories: string[];
  }>({
    businesses: [],
    featuredHotels: [],
    featuredRestaurants: [],
    featuredBarsLounges: [],
    availableRooms: [],
    popularFood: [],
    popularDrinks: [],
    specialOffers: [],
    allFoods: [],
    allDrinks: [],
    foodCategories: [],
    drinkCategories: [],
  });

  const [profileForm, setProfileForm] = useState({ fullName: '', phone: '', address: '', loyaltyPoints: 0 });
  const [savedAddresses, setSavedAddresses] = useState<string[]>([]);
  const [transactions, setTransactions] = useState<Array<Record<string, unknown>>>([]);
  const [profileMsg, setProfileMsg] = useState('');

  // Filters
  const [homeQuery, setHomeQuery] = useState('');
  const [foodCategory, setFoodCategory] = useState('All');
  const [foodSearch, setFoodSearch] = useState('');
  const [drinkCategory, setDrinkCategory] = useState('All');
  const [drinkSearch, setDrinkSearch] = useState('');
  const [selectedHotelSlug, setSelectedHotelSlug] = useState('all');

  // Room booking from Book a Room tab
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const [checkIn, setCheckIn] = useState(today);
  const [checkOut, setCheckOut] = useState(tomorrow);
  const [bookingRoom, setBookingRoom] = useState<MarketplaceRoom | null>(null);
  const [galleryRoom, setGalleryRoom] = useState<MarketplaceRoom | null>(null);
  const [guestForm, setGuestForm] = useState<GuestRegistrationFormValue>(() => createEmptyGuestRegistrationValue());
  const [guestFieldErrors, setGuestFieldErrors] = useState<Record<string, string>>({});
  const [returningGuestBanner, setReturningGuestBanner] = useState<string | null>(null);
  const [bookPaymentMethod, setBookPaymentMethod] = useState('paystack');
  const [bookingFeedback, setBookingFeedback] = useState<{ ok?: boolean; message: string } | null>(null);
  const [submittingBooking, setSubmittingBooking] = useState(false);

  // Order details + Receipts + Online Payment verification
  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null);
  const [receiptModal, setReceiptModal] = useState<{ title: string; lines: Array<[string, string]> } | null>(null);
  const [gatewaySession, setGatewaySession] = useState<PendingGatewaySession | null>(null);

  useEffect(() => {
    const t = searchParams.get('tab');
    if (t) setActiveTab(t);
  }, [searchParams]);

  const [paymentInitError, setPaymentInitError] = useState<string | null>(null);
  const handledPaystackCallbackRef = useRef<string | null>(null);

  const handleInitiateOnlinePayment = async (opts: { orderId?: string; reservationId?: string }) => {
    setPaymentInitError(null);
    try {
      const res = await fetch('/api/customer/payments/initiate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.gatewaySession) {
        setPaymentInitError(json.error || 'Could not initialize Paystack checkout for this balance.');
        return;
      }
      setGatewaySession(json.gatewaySession);
    } catch {
      setPaymentInitError('Network error while connecting to Paystack. Please retry.');
    }
  };

  useEffect(() => {
    const ref = (
      searchParams.get('gatewayRef') ||
      searchParams.get('trxref') ||
      searchParams.get('reference') ||
      ''
    ).trim();
    const orderId = (searchParams.get('orderId') || '').trim();
    const reservationId = (searchParams.get('reservationId') || '').trim();
    if (!ref || (!orderId && !reservationId) || !user || handledPaystackCallbackRef.current === ref) return;

    const matchedOrder = orderId ? orders.find((o) => o.id === orderId) : undefined;
    const matchedBooking = reservationId ? bookings.find((b) => b.id === reservationId) : undefined;
    if (!matchedOrder && !matchedBooking) return;
    handledPaystackCallbackRef.current = ref;

    setGatewaySession({
      orderId: matchedOrder?.id,
      reservationId: matchedBooking?.id,
      autoVerify: true,
      entityRef: matchedOrder ? matchedOrder.order_ref : matchedBooking!.booking_ref,
      businessName: matchedOrder ? matchedOrder.business_name : matchedBooking!.business_name,
      amount: matchedOrder
        ? Math.max(0, matchedOrder.total_amount - matchedOrder.amount_paid)
        : Number(matchedBooking!.balance_due || 0),
      currency: matchedOrder ? matchedOrder.currency : matchedBooking!.currency,
      provider: 'paystack',
      gatewayRef: ref,
      mode: 'live',
      requiresExternalRedirect: true,
      instructions: 'Verifying your Paystack payment...',
    });

    if (typeof window !== 'undefined') {
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.delete('gatewayRef');
      nextUrl.searchParams.delete('trxref');
      nextUrl.searchParams.delete('reference');
      nextUrl.searchParams.delete('orderId');
      nextUrl.searchParams.delete('reservationId');
      router.replace(nextUrl.pathname + nextUrl.search);
    }
  }, [bookings, orders, router, searchParams, user]);

  const loadAll = useCallback(async () => {
    const [authCheck, mRes] = await Promise.all([checkClientAuthMe(), fetch('/api/customer/marketplace')]);
    if (authCheck.status === 'unauthenticated') {
      router.push('/login?next=/customer');
      return;
    }
    if (authCheck.status === 'transient_error') {
      if (mRes.ok) {
        setMarketplace(await mRes.json());
      }
      return;
    }
    const meUser = authCheck.user;
    if (meUser.mustChangePassword) {
      router.replace('/change-password');
      return;
    }
    if (meUser.portalType !== 'customer') {
      router.push(resolveAuthorizedPortalPath(meUser));
      return;
    }
    setUser(meUser as never);

    if (mRes.ok) {
      setMarketplace(await mRes.json());
    }

    const [bRes, oRes, nRes, pRes] = await Promise.all([
      fetch('/api/customer/bookings'),
      fetch('/api/customer/orders'),
      fetch('/api/notifications'),
      fetch('/api/customer/profile'),
    ]);
    if (bRes.ok) setBookings((await bRes.json()).bookings || []);
    if (oRes.ok) setOrders((await oRes.json()).orders || []);
    if (nRes.ok) setNotifications((await nRes.json()).notifications || []);
    if (pRes.ok) {
      const pJson = await pRes.json();
      setProfileForm({
        fullName: pJson.user?.full_name || String(meUser.fullName || ''),
        phone: pJson.user?.phone || pJson.customer?.phone || '',
        address: pJson.customer?.address || '',
        loyaltyPoints: Number(pJson.customer?.loyalty_points || 0),
      });
      const c = pJson.customer || {};
      setGuestForm((prev) => ({
        ...prev,
        fullName: prev.fullName || String(c.full_name || pJson.user?.full_name || meUser.fullName || ''),
        phone: prev.phone || String(c.phone || pJson.user?.phone || ''),
        email: prev.email || String(c.email || pJson.user?.email || meUser.email || ''),
        address: prev.address || String(c.address || ''),
        city: prev.city || String(c.city || ''),
        stateRegion: prev.stateRegion || String(c.state_region || ''),
        country: prev.country || String(c.country || ''),
        nationality: prev.nationality || String(c.nationality || ''),
        dateOfBirth: prev.dateOfBirth || String(c.date_of_birth || ''),
        gender: prev.gender || String(c.gender || ''),
      }));
      setReturningGuestBanner(
        `Returning customer profile loaded for ${c.full_name || String(meUser.fullName || '')}. Confirm or edit your guest details.`
      );
      setSavedAddresses(
        (pJson.addresses || []).map((a: { delivery_address: string }) => a.delivery_address).filter(Boolean)
      );
      setTransactions(pJson.transactions || []);
    }
  }, [router]);

  const refreshLiveStatus = useCallback(async () => {
    try {
      const [bRes, oRes, nRes] = await Promise.all([
        fetch('/api/customer/bookings'),
        fetch('/api/customer/orders'),
        fetch('/api/notifications'),
      ]);
      if (bRes.ok) setBookings((await bRes.json()).bookings || []);
      if (oRes.ok) setOrders((await oRes.json()).orders || []);
      if (nRes.ok) setNotifications((await nRes.json()).notifications || []);
    } catch {
      // ignore offline background refresh failure
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!user) return;
    let rtOpen = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubRealtime = subscribeRealtimeChannels({
      onConnectionChange: (ok) => {
        rtOpen = ok;
      },
      onEvent: () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            refreshLiveStatus();
          }
        }, 300);
      },
    });
    const id = setInterval(() => {
      if (!rtOpen && typeof document !== 'undefined' && document.visibilityState === 'visible') {
        refreshLiveStatus();
      }
    }, 30_000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshLiveStatus();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      unsubRealtime();
      clearInterval(id);
      if (debounceTimer) clearTimeout(debounceTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [user, refreshLiveStatus]);

  const navItems: NavItem[] = [
    { id: 'home', label: 'Home', icon: <Home className="w-4 h-4" /> },
    { id: 'explore', label: 'Explore Businesses', icon: <Compass className="w-4 h-4" /> },
    { id: 'food', label: 'Order Food', icon: <UtensilsCrossed className="w-4 h-4" /> },
    { id: 'drinks', label: 'Order Drinks', icon: <Wine className="w-4 h-4" /> },
    { id: 'rooms', label: 'Book a Room', icon: <BedDouble className="w-4 h-4" /> },
    { id: 'cart', label: 'My Cart', icon: <ShoppingCart className="w-4 h-4" />, badge: cartCount },
    { id: 'bookings', label: 'My Bookings', icon: <CalendarCheck className="w-4 h-4" />, badge: bookings.length },
    { id: 'orders', label: 'My Orders', icon: <ShoppingBag className="w-4 h-4" />, badge: orders.length },
    {
      id: 'notifications',
      label: 'Notifications',
      icon: <Bell className="w-4 h-4" />,
      badge: notifications.filter((n) => !n.is_read).length,
    },
    { id: 'profile', label: 'Profile', icon: <User className="w-4 h-4" /> },
  ];

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch('/api/customer/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: profileForm.fullName, phone: profileForm.phone }),
    });
    if (res.ok) {
      setProfileMsg('Profile saved successfully.');
      loadAll();
    }
  };

  const handleReorder = (ord: OrderRow) => {
    const bizMeta: CartBusinessMeta = {
      businessId: ord.business_id,
      businessSlug: ord.business_slug,
      businessName: ord.business_name,
      branchId: ord.branch_id,
      branchName: ord.branch_name,
      currency: ord.currency || 'NGN',
      taxRate: Number(ord.tax_rate || 0),
      serviceChargeRate: Number(ord.service_charge_rate || 0),
      supportsDelivery: Number(ord.supports_delivery ?? 1) === 1,
      deliveryFee: Number(ord.business_delivery_fee ?? 1500),
    };
    const reorderItems = ord.items
      .filter((it) => it.product_id && it.is_available !== 0)
      .map((it) => ({
        product: {
          id: it.product_id,
          name: it.product_name,
          selling_price: it.unit_price,
          unit: it.serving_unit || 'unit',
          image_url: it.image_url || '',
          department_id: it.department_id || '',
          department_name: it.department_name || 'Kitchen',
          department_type: it.department_type || 'kitchen',
        },
        quantity: it.quantity,
      }));
    if (reorderItems.length === 0) return;
    setCartItemsForBusiness(bizMeta, reorderItems);
    setActiveTab('cart');
  };

  const handleBookSelectedRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bookingRoom) return;
    setSubmittingBooking(true);
    setBookingFeedback(null);
    setGuestFieldErrors({});
    try {
      const res = await fetch('/api/customer/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId: bookingRoom.businessId,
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
          paymentMethod: bookPaymentMethod,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setGuestFieldErrors(json.fieldErrors || {});
        setBookingFeedback({ ok: false, message: json.error || 'Could not confirm booking' });
        return;
      }
      setBookingRoom(null);
      if (json.requiresPaymentVerification && json.paymentGateway) {
        setGatewaySession({
          reservationId: json.reservationId,
          entityRef: json.bookingRef,
          businessName: bookingRoom.businessName,
          amount: json.totalAmount,
          currency: bookingRoom.currency,
          provider: 'paystack',
          gatewayRef: json.paymentGateway.reference,
          mode: json.paymentGateway.mode,
          authorizationUrl: json.paymentGateway.authorizationUrl,
          requiresExternalRedirect: json.paymentGateway.requiresExternalRedirect,
          instructions: json.paymentGateway.instructions,
        });
      } else {
        setBookingFeedback({
          ok: true,
          message: `Booking ${json.bookingRef} confirmed for Room ${bookingRoom.roomNumber} at ${bookingRoom.businessName}!`,
        });
        setActiveTab('bookings');
      }
      loadAll();
    } finally {
      setSubmittingBooking(false);
    }
  };

  const stayNights = useMemo(() => {
    const s = new Date(`${checkIn}T00:00:00Z`).getTime();
    const e = new Date(`${checkOut}T00:00:00Z`).getTime();
    return Math.max(1, Math.round((e - s) / 86_400_000));
  }, [checkIn, checkOut]);

  const activeOrders = orders.filter((o) => !['completed', 'cancelled'].includes(o.status));
  const upcomingBookings = bookings.filter((b) => ['confirmed', 'checked_in', 'pending'].includes(b.status));
  const recentlyViewedBusinesses = marketplace.businesses.filter((b) => recentlyViewed.includes(b.slug));

  const filteredFoods = marketplace.allFoods.filter((item) => {
    if (foodCategory !== 'All' && item.category_name.toLowerCase() !== foodCategory.toLowerCase()) return false;
    if (foodSearch.trim()) {
      const hay = `${item.name} ${item.description} ${item.business_name} ${item.category_name}`.toLowerCase();
      if (!hay.includes(foodSearch.trim().toLowerCase())) return false;
    }
    return true;
  });

  const filteredDrinks = marketplace.allDrinks.filter((item) => {
    if (drinkCategory !== 'All' && item.category_name.toLowerCase() !== drinkCategory.toLowerCase()) return false;
    if (drinkSearch.trim()) {
      const hay = `${item.name} ${item.description} ${item.business_name} ${item.category_name}`.toLowerCase();
      if (!hay.includes(drinkSearch.trim().toLowerCase())) return false;
    }
    return true;
  });

  const filteredRooms = marketplace.availableRooms.filter((r) =>
    selectedHotelSlug === 'all' ? true : r.businessSlug === selectedHotelSlug
  );

  const renderProductCard = (p: MarketplaceProduct) => {
    const qtyInCart = cartItems.find((c) => c.product.id === p.id)?.quantity || 0;
    return (
      <div
        key={p.id}
        className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden flex flex-col justify-between hover:border-sky-500/40 transition"
      >
        <div>
          <div className="relative h-36 w-full overflow-hidden">
            <img src={resolveMenuImage(p)} alt={p.name} className="w-full h-full object-cover" />
            {p.special_offer_label && (
              <span className="absolute top-2 left-2 px-2.5 py-0.5 rounded-full bg-amber-500 text-slate-950 text-[10px] font-bold">
                {p.special_offer_label}
              </span>
            )}
            <span className="absolute top-2 right-2 px-2 py-0.5 rounded-full bg-black/65 text-white text-[10px] font-semibold">
              {p.category_name}
            </span>
          </div>
          <div className="p-4 space-y-1">
            <Link href={`/b/${p.business_slug}`} className="text-[11px] font-semibold text-sky-400 hover:underline">
              {p.business_name} • {p.city || p.branch_name}
            </Link>
            <h3 className="font-bold text-sm leading-snug">{p.name}</h3>
            <p className="text-xs text-[var(--text-secondary)] line-clamp-2">{p.description}</p>
          </div>
        </div>

        <div className="px-4 py-3 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2">
          <div>
            <div className="font-bold tabular-nums text-sm">{formatMoney(p.selling_price, p.currency)}</div>
            {Number(p.original_price || 0) > p.selling_price && (
              <div className="text-[10px] line-through text-[var(--text-secondary)]">
                {formatMoney(p.original_price, p.currency)}
              </div>
            )}
          </div>
          {qtyInCart === 0 ? (
            <button
              type="button"
              onClick={() => addToCart(toBizMeta(p), p, 1)}
              className="inline-flex items-center gap-1 rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-3 py-1.5 text-xs font-semibold"
            >
              <Plus className="w-3.5 h-3.5" /> Add to Cart
            </button>
          ) : (
            <div className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/10 px-2 py-1">
              <button type="button" onClick={() => updateQuantity(p.id, -1)} className="p-0.5 hover:text-rose-400">
                <Minus className="w-3.5 h-3.5" />
              </button>
              <span className="text-xs font-bold tabular-nums w-5 text-center">{qtyInCart}</span>
              <button type="button" onClick={() => addToCart(toBizMeta(p), p, 1)} className="p-0.5 hover:text-emerald-400">
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  if (!user) {
    return (
      <BrandLoadingScreen
        label="Loading Hospitality Marketplace..."
        sublabel="Powered by HOSPITALITY OS"
      />
    );
  }

  return (
    <PortalShell
      portalTitle="Hospitality Marketplace"
      subtitle="Order food & drinks, book hotel rooms, pay online & track live status"
      userName={user?.fullName || 'Guest'}
      userRoleLabel={user?.email || 'Customer'}
      navItems={navItems}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
    >
      {paymentInitError && (
        <div className="mb-4 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-300 flex items-center justify-between gap-2">
          <span>{paymentInitError}</span>
          <button type="button" onClick={() => setPaymentInitError(null)} className="font-semibold underline">
            Dismiss
          </button>
        </div>
      )}
      {/* Persistent Cart Quick Pill at Top of Content when items exist */}
      {cartCount > 0 && activeTab !== 'cart' && cartBiz && (
        <div className="mb-5 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs sm:text-sm">
            <span className="font-bold text-emerald-400">{cartCount} item(s)</span> in your cart from{' '}
            <strong>{cartBiz.businessName}</strong> • Subtotal:{' '}
            <strong className="tabular-nums">{formatMoney(cartSubtotal, cartBiz.currency)}</strong>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab('cart')}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 text-xs font-semibold"
          >
            <ShoppingCart className="w-3.5 h-3.5" /> Open Cart &amp; Checkout →
          </button>
        </div>
      )}

      {/* 1. CUSTOMER HOMEPAGE */}
      {activeTab === 'home' && (
        <div className="space-y-8 pb-16">
          {/* Hero Search & Quick Navigation */}
          <section className="rounded-3xl border border-[var(--border-subtle)] bg-gradient-to-br from-slate-900 via-slate-900 to-sky-950 text-white p-6 sm:p-8 space-y-5">
            <div className="max-w-2xl space-y-2">
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-sky-500/20 border border-sky-400/30 text-sky-300 text-xs font-semibold">
                <Sparkles className="w-3.5 h-3.5" /> Welcome back{user?.fullName ? `, ${user.fullName.split(' ')[0]}` : ''}
              </div>
              <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">
                What would you like to order or book today?
              </h2>
              <p className="text-xs sm:text-sm text-slate-300">
                Browse registered hotels, restaurants, bars &amp; clubs. Add food or drinks to your cart or reserve a room in seconds.
              </p>
            </div>

            {/* Search Input */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setFoodSearch(homeQuery);
                setActiveTab('explore');
              }}
              className="flex flex-col sm:flex-row gap-2.5 max-w-2xl"
            >
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-3.5" />
                <input
                  value={homeQuery}
                  onChange={(e) => setHomeQuery(e.target.value)}
                  placeholder="Search hotels, restaurants, bars, clubs, meals, or drinks..."
                  className="w-full rounded-xl bg-white/10 border border-white/20 pl-10 pr-4 py-3 text-sm text-white placeholder:text-slate-300 focus:outline-none focus:border-sky-400"
                />
              </div>
              <button
                type="submit"
                className="rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold px-5 py-3 text-sm shrink-0"
              >
                Search Marketplace
              </button>
            </form>

            {/* Quick Navigation Chips */}
            <div className="flex flex-wrap gap-2 pt-1 text-xs">
              {[
                ['explore', 'Explore Businesses', <Compass key="c" className="w-3.5 h-3.5" />],
                ['food', 'Order Food', <UtensilsCrossed key="f" className="w-3.5 h-3.5" />],
                ['drinks', 'Order Drinks', <Wine key="d" className="w-3.5 h-3.5" />],
                ['rooms', 'Book a Room', <BedDouble key="r" className="w-3.5 h-3.5" />],
                ['cart', `My Cart (${cartCount})`, <ShoppingCart key="ca" className="w-3.5 h-3.5" />],
                ['orders', `My Orders (${orders.length})`, <ShoppingBag key="o" className="w-3.5 h-3.5" />],
                ['bookings', `My Bookings (${bookings.length})`, <CalendarCheck key="b" className="w-3.5 h-3.5" />],
              ].map(([tabId, label, icon]) => (
                <button
                  key={String(tabId)}
                  type="button"
                  onClick={() => setActiveTab(String(tabId))}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 font-semibold transition"
                >
                  {icon}
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </section>

          {/* Active Orders & Upcoming Reservations */}
          {(activeOrders.length > 0 || upcomingBookings.length > 0) && (
            <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {activeOrders.length > 0 && (
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold flex items-center gap-2">
                      <ShoppingBag className="w-4 h-4 text-sky-400" /> Active Orders ({activeOrders.length})
                    </h3>
                    <button type="button" onClick={() => setActiveTab('orders')} className="text-xs text-sky-400 font-semibold">
                      Track All →
                    </button>
                  </div>
                  {activeOrders.slice(0, 2).map((ord) => (
                    <div key={ord.id} className="rounded-xl bg-[var(--bg-elevated)] p-3 text-xs space-y-1.5">
                      <div className="flex justify-between font-semibold">
                        <span>
                          <span className="font-mono text-sky-400">{ord.order_ref}</span> • {ord.business_name}
                        </span>
                        <span className="uppercase text-emerald-400">{ord.effectiveStatus || ord.status}</span>
                      </div>
                      <div className="text-[var(--text-secondary)]">
                        {ord.items.map((i) => `${i.quantity}× ${i.product_name}`).join(', ')}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {upcomingBookings.length > 0 && (
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold flex items-center gap-2">
                      <CalendarCheck className="w-4 h-4 text-emerald-400" /> Upcoming Reservations ({upcomingBookings.length})
                    </h3>
                    <button type="button" onClick={() => setActiveTab('bookings')} className="text-xs text-sky-400 font-semibold">
                      Manage →
                    </button>
                  </div>
                  {upcomingBookings.slice(0, 2).map((bk) => (
                    <div key={bk.id} className="rounded-xl bg-[var(--bg-elevated)] p-3 text-xs space-y-1">
                      <div className="flex justify-between font-semibold">
                        <span>{bk.business_name} • Room {bk.room_number}</span>
                        <span className="font-mono text-sky-400">{bk.booking_ref}</span>
                      </div>
                      <div className="text-[var(--text-secondary)]">
                        {bk.check_in_date} → {bk.check_out_date} ({bk.nights}n)
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Special Offers */}
          {marketplace.specialOffers.length > 0 && (
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold flex items-center gap-2">
                  <Flame className="w-4 h-4 text-amber-400" /> Special Offers &amp; Deals
                </h3>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {marketplace.specialOffers.slice(0, 4).map(renderProductCard)}
              </div>
            </section>
          )}

          {/* Popular Food */}
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold flex items-center gap-2">
                <UtensilsCrossed className="w-4 h-4 text-sky-400" /> Popular Food — Ready to Order
              </h3>
              <button type="button" onClick={() => setActiveTab('food')} className="text-xs font-semibold text-sky-400">
                View All Food →
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {marketplace.popularFood.slice(0, 4).map(renderProductCard)}
            </div>
          </section>

          {/* Popular Drinks */}
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold flex items-center gap-2">
                <Wine className="w-4 h-4 text-emerald-400" /> Popular Drinks &amp; Cocktails
              </h3>
              <button type="button" onClick={() => setActiveTab('drinks')} className="text-xs font-semibold text-sky-400">
                View All Drinks →
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {marketplace.popularDrinks.slice(0, 4).map(renderProductCard)}
            </div>
          </section>

          {/* Available Hotel Rooms */}
          {marketplace.availableRooms.length > 0 && (
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold flex items-center gap-2">
                  <BedDouble className="w-4 h-4 text-sky-400" /> Available Hotel Rooms
                </h3>
                <button type="button" onClick={() => setActiveTab('rooms')} className="text-xs font-semibold text-sky-400">
                  Compare &amp; Book →
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {marketplace.availableRooms.slice(0, 3).map((rm) => (
                  <div
                    key={rm.id}
                    className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden flex flex-col justify-between"
                  >
                    <div>
                      <img src={resolveRoomImage(rm.images, rm.categoryName)} alt={rm.roomNumber} className="w-full h-36 object-cover" />
                      <div className="p-4 space-y-1">
                        <div className="text-[11px] font-semibold text-sky-400">{rm.businessName} • {rm.city}</div>
                        <h4 className="font-bold text-sm">Room {rm.roomNumber} ({rm.categoryName})</h4>
                        <p className="text-xs text-[var(--text-secondary)] line-clamp-2">{rm.description}</p>
                      </div>
                    </div>
                    <div className="px-4 py-3 border-t border-[var(--border-subtle)] flex items-center justify-between">
                      <span className="font-bold text-sm tabular-nums">{formatMoney(rm.pricePerNight, rm.currency)}/night</span>
                      <button
                        type="button"
                        onClick={() => {
                          setBookingRoom(rm);
                          setActiveTab('rooms');
                        }}
                        className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-3 py-1.5 text-xs font-semibold"
                      >
                        Book Room
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Featured Categories: Hotels, Restaurants, Bars & Lounges, Nearby, Recently Viewed */}
          {[
            ['Featured Hotels', marketplace.featuredHotels],
            ['Featured Restaurants', marketplace.featuredRestaurants],
            ['Featured Bars, Lounges & Clubs', marketplace.featuredBarsLounges],
            ['Nearby & All Registered Businesses', marketplace.businesses],
            ...(recentlyViewedBusinesses.length > 0 ? [['Recently Viewed Businesses', recentlyViewedBusinesses] as const] : []),
          ].map(([title, list]) => {
            const bizList = list as MarketplaceBusiness[];
            if (bizList.length === 0) return null;
            return (
              <section key={String(title)} className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-base font-bold flex items-center gap-2">
                    <Building2 className="w-4 h-4 text-sky-400" /> {String(title)}
                  </h3>
                  <button type="button" onClick={() => setActiveTab('explore')} className="text-xs font-semibold text-sky-400">
                    Explore All →
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {bizList.slice(0, 3).map((b) => (
                    <Link
                      key={b.id}
                      href={`/b/${b.slug}`}
                      className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-sky-500/50 transition overflow-hidden flex flex-col justify-between"
                    >
                      <div>
                        {b.coverUrl && <img src={b.coverUrl} alt={b.name} className="w-full h-32 object-cover" />}
                        <div className="p-4 space-y-2">
                          <div className="flex items-center justify-between text-xs">
                            <span className="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-400 font-semibold">{b.category}</span>
                            <span className="text-amber-400 font-semibold inline-flex items-center gap-1">
                              <Star className="w-3 h-3 fill-amber-400" /> {b.ratingAvg.toFixed(1)}
                            </span>
                          </div>
                          <h4 className="font-bold text-sm">{b.name}</h4>
                          <div className="text-xs text-[var(--text-secondary)] flex items-center gap-1">
                            <MapPin className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                            <span className="truncate">{b.address}, {b.city}</span>
                          </div>
                        </div>
                      </div>
                      <div className="px-4 py-2.5 border-t border-[var(--border-subtle)] text-xs flex items-center justify-between text-sky-400 font-semibold">
                        <span>{b.minMenuPrice ? `Menu from ${formatMoney(b.minMenuPrice, b.currency)}` : b.operatingHours}</span>
                        <span>Open Menu &amp; Book →</span>
                      </div>
                    </Link>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* 2. EXPLORE BUSINESSES */}
      {activeTab === 'explore' && <BusinessDirectory />}

      {/* 3. ORDER FOOD */}
      {activeTab === 'food' && (
        <div className="space-y-5 pb-16">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold">Order Food Online</h2>
                <p className="text-xs text-[var(--text-secondary)]">
                  Browse rice dishes, soups, swallow, grills, snacks &amp; desserts across registered restaurants.
                </p>
              </div>
              <input
                value={foodSearch}
                onChange={(e) => setFoodSearch(e.target.value)}
                placeholder="Search meals or restaurants..."
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3.5 py-2 text-xs w-full sm:w-64"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {['All', ...Array.from(new Set([...marketplace.foodCategories, 'Rice dishes', 'Soups', 'Swallow', 'Grills', 'Snacks', 'Desserts']))].map(
                (cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setFoodCategory(cat)}
                    className={`px-3 py-1.5 rounded-full text-xs font-medium border ${
                      foodCategory === cat
                        ? 'bg-sky-600 text-white border-sky-600'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {cat}
                  </button>
                )
              )}
            </div>
          </div>
          {filteredFoods.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-secondary)]">
              No food items matched this category. Try selecting &quot;All&quot; or exploring a venue directly.
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {filteredFoods.map(renderProductCard)}
            </div>
          )}
        </div>
      )}

      {/* 4. ORDER DRINKS */}
      {activeTab === 'drinks' && (
        <div className="space-y-5 pb-16">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold">Order Drinks, Wines &amp; Cocktails</h2>
                <p className="text-xs text-[var(--text-secondary)]">
                  Browse soft drinks, juices, water, cellar wines, spirits &amp; handcrafted cocktails.
                </p>
              </div>
              <input
                value={drinkSearch}
                onChange={(e) => setDrinkSearch(e.target.value)}
                placeholder="Search drinks, bars, lounges..."
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3.5 py-2 text-xs w-full sm:w-64"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {['All', ...Array.from(new Set([...marketplace.drinkCategories, 'Soft drinks', 'Juices', 'Water', 'Wines', 'Spirits', 'Cocktails']))].map(
                (cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setDrinkCategory(cat)}
                    className={`px-3 py-1.5 rounded-full text-xs font-medium border ${
                      drinkCategory === cat
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {cat}
                  </button>
                )
              )}
            </div>
          </div>
          {filteredDrinks.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-secondary)]">
              No drinks matched this filter. Try &quot;All&quot;.
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {filteredDrinks.map(renderProductCard)}
            </div>
          )}
        </div>
      )}

      {/* 5. BOOK A ROOM */}
      {activeTab === 'rooms' && (
        <div className="space-y-5 pb-16">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 flex flex-wrap items-end gap-4">
            <div className="min-w-[200px]">
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Select Hotel</label>
              <select
                value={selectedHotelSlug}
                onChange={(e) => setSelectedHotelSlug(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-sm"
              >
                <option value="all">All Registered Hotels</option>
                {marketplace.featuredHotels.map((h) => (
                  <option key={h.id} value={h.slug}>
                    {h.name} ({h.city})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Check-In</label>
              <div className="relative">
                <Calendar className="w-4 h-4 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
                <input
                  type="date"
                  min={today}
                  value={checkIn}
                  onChange={(e) => setCheckIn(e.target.value)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-9 pr-3 py-2 text-sm"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Check-Out</label>
              <div className="relative">
                <Calendar className="w-4 h-4 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
                <input
                  type="date"
                  min={checkIn}
                  value={checkOut}
                  onChange={(e) => setCheckOut(e.target.value)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-9 pr-3 py-2 text-sm"
                />
              </div>
            </div>
            <div className="text-xs text-[var(--text-secondary)] pb-2">
              Stay Duration: <strong className="text-[var(--text-primary)]">{stayNights} night(s)</strong>
            </div>
          </div>

          {bookingFeedback && (
            <div
              className={`rounded-xl border p-4 text-xs font-medium ${
                bookingFeedback.ok
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400'
                  : 'border-rose-500/40 bg-rose-500/10 text-rose-400'
              }`}
            >
              {bookingFeedback.message}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {filteredRooms.map((rm) => {
              const sub = rm.pricePerNight * stayNights;
              const estTotal = sub + sub * (rm.taxRate / 100) + sub * (rm.serviceChargeRate / 100);
              return (
                <div
                  key={rm.id}
                  className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden flex flex-col justify-between"
                >
                  <div>
                    <div className="relative">
                      <img
                        src={resolveRoomImage(rm.images, rm.categoryName)}
                        alt={rm.roomNumber}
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
                          Gallery ({rm.images.length})
                        </button>
                      )}
                    </div>
                    <div className="p-5 space-y-2">
                      <div className="flex justify-between text-xs">
                        <Link href={`/b/${rm.businessSlug}`} className="font-semibold text-sky-400 hover:underline">
                          {rm.businessName}
                        </Link>
                        <span className="uppercase text-[11px] font-semibold text-emerald-400">{rm.categoryName}</span>
                      </div>
                      <h3 className="text-base font-bold">
                        Room {rm.roomNumber}{rm.roomName ? ` — ${rm.roomName}` : ''} • {rm.branchName}
                      </h3>
                      <p className="text-[11px] text-[var(--text-secondary)]">
                        Max {rm.maxOccupancy} guests{rm.bedType ? ` • ${rm.bedType}` : ''}
                      </p>
                      <p className="text-xs text-[var(--text-secondary)]">{rm.description}</p>
                      <div className="flex flex-wrap gap-1">
                        {(rm.facilities || rm.amenities).map((a) => (
                          <span key={a} className="px-2 py-0.5 rounded-md bg-[var(--bg-elevated)] text-[11px] text-[var(--text-secondary)]">
                            {a}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="p-5 pt-3 border-t border-[var(--border-subtle)] flex items-end justify-between gap-2">
                    <div>
                      <div className="text-xs text-[var(--text-secondary)]">{formatMoney(rm.pricePerNight, rm.currency)} / night</div>
                      <div className="text-base font-bold tabular-nums">{formatMoney(estTotal, rm.currency)} total</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setBookingRoom(rm)}
                      className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2 text-xs font-semibold"
                    >
                      Reserve Room
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 6. MY CART & CHECKOUT */}
      {activeTab === 'cart' && (
        <div className="pb-16">
          <CustomerCheckoutPanel
            customerName={profileForm.fullName || user?.fullName || ''}
            customerPhone={profileForm.phone}
            savedAddresses={savedAddresses}
            activeBookings={bookings}
            onOrderSubmitted={() => {
              loadAll();
              setActiveTab('orders');
            }}
            onBrowseExplore={() => setActiveTab('food')}
          />
        </div>
      )}

      {/* 7. MY BOOKINGS */}
      {activeTab === 'bookings' && (
        <div className="space-y-4 pb-16">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-bold">My Room Reservations</h2>
            <button
              type="button"
              onClick={() => setActiveTab('rooms')}
              className="rounded-xl bg-sky-600 text-white px-3.5 py-2 text-xs font-semibold"
            >
              + Book a Room
            </button>
          </div>
          {bookings.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-sm text-[var(--text-secondary)]">
              You have no room bookings yet. Select &quot;Book a Room&quot; to reserve a stay.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {bookings.map((b) => (
                <div key={b.id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs font-bold text-sky-400">{b.booking_ref}</span>
                    <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-400 uppercase">
                      {b.status.replace('_', ' ')}
                    </span>
                  </div>
                  <div>
                    <Link href={`/b/${b.business_slug}`} className="font-bold text-base hover:text-sky-400">
                      {b.business_name}
                    </Link>
                    <div className="text-xs text-[var(--text-secondary)]">
                      {b.branch_name} • Room {b.room_number} ({b.room_category})
                    </div>
                  </div>
                  <div className="text-xs grid grid-cols-2 gap-2 rounded-xl bg-[var(--bg-elevated)] p-3">
                    <div>
                      <span className="text-[var(--text-secondary)]">Check-in:</span> <strong>{b.check_in_date}</strong>
                    </div>
                    <div>
                      <span className="text-[var(--text-secondary)]">Check-out:</span> <strong>{b.check_out_date}</strong>
                    </div>
                    <div>
                      <span className="text-[var(--text-secondary)]">Total ({b.nights}n):</span>{' '}
                      <strong>{formatMoney(b.total_amount, b.currency)}</strong>
                    </div>
                    <div>
                      <span className="text-[var(--text-secondary)]">Balance:</span>{' '}
                      <strong className={b.balance_due > 0 ? 'text-amber-400' : 'text-emerald-400'}>
                        {formatMoney(b.balance_due, b.currency)}
                      </strong>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() =>
                        setReceiptModal({
                          title: `Accommodation Invoice — ${b.booking_ref}`,
                          lines: [
                            ['Property', `${b.business_name} (${b.branch_name})`],
                            ['Room', `Room ${b.room_number} — ${b.room_category}`],
                            ['Stay Dates', `${b.check_in_date} to ${b.check_out_date} (${b.nights} nights)`],
                            ['Total Amount', formatMoney(b.total_amount, b.currency)],
                            ['Amount Paid', formatMoney(b.amount_paid, b.currency)],
                            ['Balance Due', formatMoney(b.balance_due, b.currency)],
                            ['Status', b.status.toUpperCase()],
                          ],
                        })
                      }
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-sky-400 hover:underline"
                    >
                      <Printer className="w-3.5 h-3.5" /> View Receipt
                    </button>
                    {b.balance_due > 0.01 && b.status !== 'cancelled' && (
                      <button
                        type="button"
                        onClick={() => handleInitiateOnlinePayment({ reservationId: b.id })}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-400 hover:underline"
                      >
                        <CreditCard className="w-3.5 h-3.5" /> Pay Balance Online
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 8. MY ORDERS & LIVE TRACKING */}
      {activeTab === 'orders' && (
        <div className="space-y-4 pb-16">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-bold">My Orders &amp; Live Tracking</h2>
            <button
              type="button"
              onClick={() => setActiveTab('food')}
              className="rounded-xl bg-sky-600 text-white px-3.5 py-2 text-xs font-semibold"
            >
              + New Order
            </button>
          </div>
          {orders.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-sm text-[var(--text-secondary)]">
              No orders placed yet. Browse food &amp; drinks to start ordering!
            </div>
          ) : (
            <div className="space-y-4">
              {orders.map((ord) => {
                const stepIdx = getStepIndex(ord);
                const expanded = expandedOrderId === ord.id;
                const displayStatus = (ord.effectiveStatus || ord.status).replace(/_/g, ' ');
                return (
                  <div key={ord.id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="font-mono text-xs font-bold text-sky-400">{ord.order_ref}</span>
                        <Link href={`/b/${ord.business_slug}`} className="ml-2 font-bold hover:text-sky-400">
                          {ord.business_name}
                        </Link>
                        <span className="ml-2 text-xs text-[var(--text-secondary)]">
                          ({ord.order_type.replace('_', ' ')} {ord.table_or_room_label ? `• ${ord.table_or_room_label}` : ''})
                        </span>
                        <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">{ord.created_at}</div>
                      </div>
                      <div className="text-right">
                        <div className="font-bold tabular-nums">{formatMoney(ord.total_amount, ord.currency)}</div>
                        <div className="text-[11px] uppercase">
                          Status: <strong className="text-emerald-400">{displayStatus}</strong> • Pay:{' '}
                          <strong className={ord.payment_status === 'paid' ? 'text-emerald-400' : 'text-amber-400'}>
                            {ord.payment_status}
                          </strong>
                        </div>
                      </div>
                    </div>

                    {/* Type-Aware Order Progress Timeline, Live ETA & Delivery Map */}
                    <OrderTrackingTimeline
                      orderType={ord.order_type}
                      status={ord.status}
                      effectiveStatus={ord.effectiveStatus || ord.status}
                      estimatedPrepMinutes={ord.estimated_prep_minutes}
                      estimatedReadyAt={ord.estimated_ready_at}
                      estimatedDeliveryAt={ord.estimated_delivery_at}
                      rejectionReason={ord.rejection_reason}
                      etaHistory={ord.etaHistory}
                      delivery={ord.delivery}
                      customerNotifications={ord.customerNotifications}
                    />

                    {/* Department Split Breakdown */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {ord.departmentQueues.map((dq) => (
                        <div key={dq.id} className="rounded-xl bg-[var(--bg-elevated)] p-3 text-xs space-y-1">
                          <div className="flex justify-between font-semibold">
                            <span>{dq.department_name}</span>
                            <span className="text-sky-400 uppercase">{dq.status}</span>
                          </div>
                          <div className="text-[var(--text-secondary)]">
                            {ord.items
                              .filter((i) => !i.department_id || i.department_id === dq.department_id)
                              .map((i) => `${i.quantity}× ${i.product_name}`)
                              .join(', ')}
                          </div>
                        </div>
                      ))}
                    </div>

                    {expanded && (
                      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-4 text-xs space-y-2">
                        <div className="font-semibold">Full Order Breakdown</div>
                        {ord.items.map((it) => (
                          <div key={it.id} className="flex justify-between">
                            <span>
                              {it.quantity}× {it.product_name} ({it.serving_unit})
                            </span>
                            <span className="tabular-nums">{formatMoney(it.line_total, ord.currency)}</span>
                          </div>
                        ))}
                        <div className="border-t border-[var(--border-subtle)] pt-2 space-y-1 text-[var(--text-secondary)]">
                          <div className="flex justify-between">
                            <span>Subtotal</span>
                            <span>{formatMoney(ord.subtotal, ord.currency)}</span>
                          </div>
                          <div className="flex justify-between">
                            <span>VAT + Service Charge</span>
                            <span>{formatMoney(ord.tax_amount + ord.service_charge, ord.currency)}</span>
                          </div>
                          {Number(ord.delivery_fee || 0) > 0 && (
                            <div className="flex justify-between">
                              <span>Delivery Fee ({ord.delivery_address})</span>
                              <span>{formatMoney(Number(ord.delivery_fee), ord.currency)}</span>
                            </div>
                          )}
                          <div className="flex justify-between font-bold text-[var(--text-primary)]">
                            <span>Total</span>
                            <span>{formatMoney(ord.total_amount, ord.currency)}</span>
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-4 text-xs">
                      <button
                        type="button"
                        onClick={() => setExpandedOrderId(expanded ? null : ord.id)}
                        className="font-semibold text-[var(--text-secondary)] hover:text-sky-400"
                      >
                        {expanded ? 'Hide Details' : 'Order Details'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleReorder(ord)}
                        className="inline-flex items-center gap-1 font-semibold text-sky-400 hover:underline"
                      >
                        <RefreshCw className="w-3.5 h-3.5" /> Reorder Items
                      </button>
                      {ord.payment_status !== 'paid' && ord.status !== 'cancelled' && (
                        <button
                          type="button"
                          onClick={() => handleInitiateOnlinePayment({ orderId: ord.id })}
                          className="inline-flex items-center gap-1 font-semibold text-emerald-400 hover:underline"
                        >
                          <CreditCard className="w-3.5 h-3.5" /> Pay / Verify Online
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setReceiptModal({
                            title: `Order Receipt — ${ord.order_ref}`,
                            lines: [
                              ['Venue', `${ord.business_name} (${ord.branch_name})`],
                              ['Items', ord.items.map((i) => `${i.quantity}× ${i.product_name} (${formatMoney(i.line_total, ord.currency)})`).join('; ')],
                              ['Subtotal', formatMoney(ord.subtotal, ord.currency)],
                              ['VAT + Service', formatMoney(ord.tax_amount + ord.service_charge, ord.currency)],
                              ...(Number(ord.delivery_fee || 0) > 0
                                ? [['Delivery Fee', formatMoney(Number(ord.delivery_fee), ord.currency)] as [string, string]]
                                : []),
                              ['Total Paid', `${formatMoney(ord.amount_paid, ord.currency)} / ${formatMoney(ord.total_amount, ord.currency)}`],
                              ['Status', displayStatus.toUpperCase()],
                            ],
                          })
                        }
                        className="inline-flex items-center gap-1 font-semibold text-sky-400 hover:underline"
                      >
                        <Printer className="w-3.5 h-3.5" /> View Receipt
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 9. NOTIFICATIONS */}
      {activeTab === 'notifications' && (
        <div className="space-y-3 pb-16">
          <h2 className="text-lg font-bold">Notifications</h2>
          {notifications.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-sm text-[var(--text-secondary)]">
              No notifications yet.
            </div>
          ) : (
            notifications.map((n) => (
              <div key={n.id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-xs">
                <div className="flex items-center justify-between">
                  <div className="font-semibold text-sm">{n.title}</div>
                  <span className="text-[11px] text-[var(--text-secondary)]">{n.created_at}</span>
                </div>
                <p className="text-[var(--text-secondary)] mt-1">{n.message}</p>
              </div>
            ))
          )}
        </div>
      )}

      {/* 10. RETURNING CUSTOMER PROFILE & HISTORY */}
      {activeTab === 'profile' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 pb-16">
          <form onSubmit={handleSaveProfile} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 text-sm h-fit">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold">Returning Customer Profile</h2>
              <span className="px-2.5 py-1 rounded-full bg-amber-500/15 text-amber-400 text-xs font-semibold">
                {profileForm.loyaltyPoints} Loyalty Pts
              </span>
            </div>
            {profileMsg && <div className="text-xs text-emerald-400">{profileMsg}</div>}
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Full Name</label>
              <input
                value={profileForm.fullName}
                onChange={(e) => setProfileForm((p) => ({ ...p, fullName: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Phone Number</label>
              <input
                value={profileForm.phone}
                onChange={(e) => setProfileForm((p) => ({ ...p, phone: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
            {savedAddresses.length > 0 && (
              <div>
                <div className="text-xs text-[var(--text-secondary)] mb-1">Saved Delivery Addresses</div>
                <div className="space-y-1 text-xs">
                  {savedAddresses.map((a) => (
                    <div key={a} className="rounded-lg bg-[var(--bg-elevated)] px-3 py-2">{a}</div>
                  ))}
                </div>
              </div>
            )}
            <button type="submit" className="rounded-xl bg-sky-600 text-white px-4 py-2 text-xs font-semibold">
              Save Profile Changes
            </button>
          </form>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-3 text-xs">
            <h3 className="text-base font-bold">Payment &amp; Receipt History ({transactions.length})</h3>
            {transactions.length === 0 ? (
              <div className="py-6 text-center text-[var(--text-secondary)]">No completed payments recorded yet.</div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)] max-h-96 overflow-y-auto">
                {transactions.map((t) => (
                  <div key={String(t.id)} className="py-2.5 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold">{String(t.business_name)}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {String(t.payment_ref)} • {String(t.payment_method).replace('_', ' ')} • {String(t.created_at)}
                      </div>
                    </div>
                    <span className="font-bold tabular-nums text-emerald-400">
                      {formatMoney(Number(t.amount || 0), String(t.currency || 'NGN'))}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="lg:col-span-2">
            <DeviceSessionsPanel />
          </div>
        </div>
      )}

      {/* Book Room Modal (from Book a Room tab) */}
      {bookingRoom && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-4" onClick={() => setBookingRoom(null)}>
          <form
            onSubmit={handleBookSelectedRoom}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-6 space-y-4 shadow-2xl"
          >
            <div>
              <h3 className="text-lg font-bold">
                Book Room {bookingRoom.roomNumber} — {bookingRoom.businessName}
              </h3>
              <p className="text-xs text-[var(--text-secondary)]">
                {checkIn} → {checkOut} ({stayNights} night{stayNights > 1 ? 's' : ''})
              </p>
            </div>

            {bookingFeedback && !bookingFeedback.ok && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {bookingFeedback.message}
              </div>
            )}

            <GuestRegistrationFormSection
              value={guestForm}
              onChange={setGuestForm}
              config={
                marketplace?.businesses.find((b) => b.id === bookingRoom.businessId)?.guestRegistrationConfig || null
              }
              stage="booking"
              checkInDate={checkIn}
              fieldErrors={guestFieldErrors}
              returningBanner={returningGuestBanner}
            />

            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Payment Option</label>
              <select
                value={bookPaymentMethod}
                onChange={(e) => setBookPaymentMethod(e.target.value)}
                className="w-full min-h-[44px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-sm sm:text-xs"
              >
                <option value="paystack">Paystack Online</option>
                <option value="bank_transfer">Bank Transfer</option>
                <option value="cash">Pay at Hotel Reception</option>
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
                disabled={submittingBooking}
                className="px-4 py-2.5 min-h-[44px] rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
              >
                {submittingBooking ? 'Booking...' : 'Confirm Reservation'}
              </button>
            </div>
          </form>
        </div>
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
            currency: galleryRoom.currency,
            description: galleryRoom.description,
            facilities: galleryRoom.facilities || galleryRoom.amenities,
            images: galleryRoom.images,
            available: galleryRoom.status !== 'maintenance',
            onReserve: () => setBookingRoom(galleryRoom),
          }}
          onClose={() => setGalleryRoom(null)}
        />
      )}

      {gatewaySession && (
        <PaymentVerificationModal
          session={gatewaySession}
          onVerified={() => {
            setGatewaySession(null);
            loadAll();
          }}
          onClose={() => {
            setGatewaySession(null);
            loadAll();
          }}
        />
      )}

      {receiptModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setReceiptModal(null)}>
          <div
            className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="font-bold text-base">{receiptModal.title}</h3>
            <div className="divide-y divide-[var(--border-subtle)] text-xs">
              {receiptModal.lines.map(([k, v]) => (
                <div key={k} className="py-2 flex justify-between gap-4">
                  <span className="text-[var(--text-secondary)]">{k}</span>
                  <span className="font-medium text-right">{v}</span>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 no-print">
              <button
                type="button"
                onClick={() => window.print()}
                className="px-3.5 py-2 rounded-xl bg-sky-600 text-white text-xs font-semibold"
              >
                Print / Save PDF
              </button>
              <button
                type="button"
                onClick={() => setReceiptModal(null)}
                className="px-3.5 py-2 rounded-xl border border-[var(--border-subtle)] text-xs"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </PortalShell>
  );
}

export default function CustomerPortalPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--bg-app)] p-8 text-center text-sm text-[var(--text-secondary)]">Loading customer portal...</div>}>
      <CustomerPortalContent />
    </Suspense>
  );
}
