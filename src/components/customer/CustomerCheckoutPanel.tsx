'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ArrowRight,
  BedDouble,
  CheckCircle2,
  CreditCard,
  MapPin,
  Minus,
  Plus,
  ShoppingBag,
  ShoppingCart,
  Trash2,
  Truck,
  Utensils,
} from 'lucide-react';
import { resolveMenuImage, useCustomerCart } from './CartContext';
import { PaymentVerificationModal, PendingGatewaySession } from './PaymentVerificationModal';
import { formatMoney } from '@/lib/utils/format';

interface ActiveBookingInfo {
  id: string;
  business_id: string;
  booking_ref: string;
  room_id: string;
  room_number: string;
  status: string;
}

export function CustomerCheckoutPanel({
  customerName = '',
  customerPhone = '',
  savedAddresses = [],
  activeBookings = [],
  onOrderSubmitted,
  onBrowseExplore,
}: {
  customerName?: string;
  customerPhone?: string;
  savedAddresses?: string[];
  activeBookings?: ActiveBookingInfo[];
  onOrderSubmitted?: (orderRef: string) => void;
  onBrowseExplore?: () => void;
}) {
  const router = useRouter();
  const { business, items, totalCount, subtotal, taxAmount, serviceCharge, updateQuantity, removeItem, clearCart } =
    useCustomerCart();

  const [tables, setTables] = useState<Array<{ id: string; table_number: string; zone: string; capacity: number }>>([]);
  const [departments, setDepartments] = useState<Array<{ id: string; name: string; type: string }>>([]);

  const [orderType, setOrderType] = useState<'dine_in' | 'room_service' | 'takeaway' | 'delivery'>('dine_in');
  const [selectedTableId, setSelectedTableId] = useState('');
  const [tableOrRoomLabel, setTableOrRoomLabel] = useState('');
  const [selectedRoomId, setSelectedRoomId] = useState('');
  const [confirmName, setConfirmName] = useState(customerName);
  const [confirmPhone, setConfirmPhone] = useState(customerPhone);
  const [deliveryAddress, setDeliveryAddress] = useState(savedAddresses[0] || '');
  const [deliveryInstructions, setDeliveryInstructions] = useState('');
  const [deliveryZones, setDeliveryZones] = useState<Array<{ id: string; name: string; delivery_fee: number; estimated_delivery_minutes: number }>>([]);
  const [selectedZoneId, setSelectedZoneId] = useState('');
  const [customerCoords, setCustomerCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [deliveryQuote, setDeliveryQuote] = useState<{
    deliverable: boolean;
    reason?: string | null;
    customerFee: number;
    freeDeliveryApplied?: boolean;
    estimatedDeliveryMinutes?: number;
    allowCashOnDelivery?: boolean;
    notice?: string;
  } | null>(null);
  const [specialInstructions, setSpecialInstructions] = useState('');
  const [paymentChoice, setPaymentChoice] = useState<
    | 'online_paystack'
    | 'bank_transfer'
    | 'virtual_account'
    | 'pay_at_counter'
    | 'pay_at_restaurant'
    | 'pay_on_delivery'
    | 'charge_to_room'
  >('online_paystack');
  const [checkoutConfig, setCheckoutConfig] = useState<{
    methods: Array<{ key: string; enabled: boolean; displayName: string; mode?: string }>;
    bankAccounts: Array<{ id: string; bank_name: string; account_name: string; account_number: string; purpose: string }>;
    defaultBankAccount: { id: string; bank_name: string; account_name: string; account_number: string } | null;
    supportsVirtualAccount: boolean;
  } | null>(null);
  const [bankTransferModal, setBankTransferModal] = useState<{
    orderId: string;
    orderRef: string;
    amount: number;
    bankAccount: { id: string; bank_name: string; account_name: string; account_number: string };
  } | null>(null);
  const [transferRefInput, setTransferRefInput] = useState('');
  const [senderNameInput, setSenderNameInput] = useState('');
  const [virtualAccountInfo, setVirtualAccountInfo] = useState<{
    bank_name: string;
    account_number: string;
    account_name: string;
    transaction_ref: string;
    expected_amount: number;
  } | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submittedBanner, setSubmittedBanner] = useState('');
  const [gatewaySession, setGatewaySession] = useState<PendingGatewaySession | null>(null);

  useEffect(() => {
    if (customerName && !confirmName) setConfirmName(customerName);
    if (customerPhone && !confirmPhone) setConfirmPhone(customerPhone);
  }, [customerName, customerPhone, confirmName, confirmPhone]);

  useEffect(() => {
    if (!business) return;
    Promise.all([
      fetch(`/api/public/businesses/${encodeURIComponent(business.businessSlug)}?branchId=${encodeURIComponent(business.branchId)}`).then((r) => r.json()),
      fetch(`/api/customer/checkout-options?businessId=${encodeURIComponent(business.businessId)}`).then((r) => r.json()),
      fetch(`/api/customer/delivery-quote?businessId=${encodeURIComponent(business.businessId)}&branchId=${encodeURIComponent(business.branchId)}`).then((r) => r.json()),
    ])
      .then(([bizJson, payCfg, dqJson]) => {
        setTables(bizJson.tables || []);
        setDepartments(bizJson.departments || []);
        if (dqJson?.zones) {
          setDeliveryZones(dqJson.zones);
          if (dqJson.zones.length > 0 && !selectedZoneId) {
            setSelectedZoneId(dqJson.zones[0].id);
          }
        }
        if (bizJson.tables?.length > 0) {
          setSelectedTableId((prev) => {
            if (prev) return prev;
            setTableOrRoomLabel(`Table ${bizJson.tables[0].table_number}`);
            return bizJson.tables[0].id;
          });
        }
        if (payCfg?.methods) {
          setCheckoutConfig(payCfg);
          const enabledKeys = new Set(
            (payCfg.methods as Array<{ key: string; enabled: boolean }>).filter((m) => m.enabled).map((m) => m.key)
          );
          if (enabledKeys.has('paystack')) setPaymentChoice('online_paystack');
          else if (enabledKeys.has('bank_transfer')) setPaymentChoice('bank_transfer');
          else if (enabledKeys.has('cash')) setPaymentChoice('pay_at_counter');
        }
      })
      .catch(() => undefined);
  }, [business?.businessId, business?.businessSlug, business?.branchId]);

  const matchingActiveBookings = activeBookings.filter(
    (b) => business && b.business_id === business.businessId && ['confirmed', 'checked_in'].includes(b.status)
  );

  useEffect(() => {
    if (matchingActiveBookings.length > 0 && !selectedRoomId) {
      setSelectedRoomId(matchingActiveBookings[0].room_id);
    }
  }, [matchingActiveBookings, selectedRoomId]);

  useEffect(() => {
    if (!business || orderType !== 'delivery') {
      setDeliveryQuote(null);
      return;
    }
    const ctrl = new AbortController();
    fetch('/api/customer/delivery-quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        businessId: business.businessId,
        branchId: business.branchId,
        zoneId: selectedZoneId || null,
        orderSubtotal: subtotal,
        customerLat: customerCoords?.lat ?? null,
        customerLng: customerCoords?.lng ?? null,
      }),
    })
      .then((r) => r.json())
      .then((j) => {
        if (j?.quote) setDeliveryQuote(j.quote);
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [business, orderType, selectedZoneId, subtotal, customerCoords]);

  if (!business || items.length === 0) {
    return (
      <div className="space-y-4">
        {submittedBanner && (
          <div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-5 text-sm text-emerald-400 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="w-5 h-5 shrink-0" />
              <span>{submittedBanner}</span>
            </div>
            {onOrderSubmitted && (
              <button
                type="button"
                onClick={() => onOrderSubmitted('')}
                className="px-3.5 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold shrink-0"
              >
                Track in My Orders →
              </button>
            )}
          </div>
        )}
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-12 text-center space-y-4">
          <ShoppingCart className="w-10 h-10 text-[var(--text-secondary)] mx-auto" />
          <h3 className="text-lg font-bold">Your Cart is Empty</h3>
          <p className="text-xs text-[var(--text-secondary)] max-w-md mx-auto">
            Browse registered hotels, restaurants, bars, or lounges to add meals, drinks, and services to your cart.
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            {onBrowseExplore ? (
              <button
                type="button"
                onClick={onBrowseExplore}
                className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-5 py-2.5 text-xs font-semibold"
              >
                Explore Food, Drinks & Venues
              </button>
            ) : (
              <Link
                href="/customer?tab=explore"
                className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-5 py-2.5 text-xs font-semibold"
              >
                Explore Venues
              </Link>
            )}
          </div>
        </div>
        {gatewaySession && (
          <PaymentVerificationModal
            session={gatewaySession}
            onVerified={(receiptNo) => {
              setSubmittedBanner(
                `Order ${gatewaySession.entityRef} paid & verified! Receipt: ${receiptNo}. View live status in My Orders.`
              );
              setGatewaySession(null);
              onOrderSubmitted?.(gatewaySession.entityRef);
            }}
            onClose={() => {
              setSubmittedBanner(
                `Order ${gatewaySession.entityRef} submitted cleanly! Complete online payment anytime from My Orders or pay at the venue.`
              );
              setGatewaySession(null);
            }}
          />
        )}
      </div>
    );
  }

  const deliveryFee =
    orderType === 'delivery' && business.supportsDelivery
      ? deliveryQuote
        ? deliveryQuote.customerFee
        : business.deliveryFee
      : 0;
  const grandTotal = Math.round((subtotal + taxAmount + serviceCharge + deliveryFee) * 100) / 100;
  const currency = business.currency || 'NGN';

  const handleConfirmOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (orderType === 'dine_in' && !tableOrRoomLabel.trim()) {
      setError('Please select or enter your table number for Dine-In.');
      return;
    }
    if (orderType === 'room_service' && !selectedRoomId && !tableOrRoomLabel.trim()) {
      setError('Please select or enter your verified room number for Room Service.');
      return;
    }
    if (orderType === 'takeaway' && (!confirmName.trim() || !confirmPhone.trim())) {
      setError('Please confirm your full name and phone number for Takeaway.');
      return;
    }
    if (orderType === 'delivery' && !deliveryAddress.trim()) {
      setError('Please enter your delivery address.');
      return;
    }
    if (paymentChoice === 'charge_to_room' && !selectedRoomId && !tableOrRoomLabel.trim()) {
      setError('Please select your active hotel room reservation to charge to room account.');
      return;
    }

    setSubmitting(true);
    try {
      const resolvedLabel =
        orderType === 'dine_in'
          ? tableOrRoomLabel
          : orderType === 'room_service' || paymentChoice === 'charge_to_room'
            ? tableOrRoomLabel ||
              (matchingActiveBookings.find((b) => b.room_id === selectedRoomId)
                ? `Room ${matchingActiveBookings.find((b) => b.room_id === selectedRoomId)!.room_number}`
                : '')
            : orderType === 'takeaway'
              ? `Takeaway (${confirmPhone})`
              : `Delivery: ${deliveryAddress.slice(0, 40)}`;

      const res = await fetch('/api/customer/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId: business.businessId,
          branchId: business.branchId,
          customerName: confirmName || undefined,
          customerPhone: confirmPhone || undefined,
          orderType,
          tableId: orderType === 'dine_in' ? selectedTableId || null : null,
          roomId: orderType === 'room_service' || paymentChoice === 'charge_to_room' ? selectedRoomId || null : null,
          tableOrRoomLabel: resolvedLabel,
          deliveryAddress: orderType === 'delivery' ? deliveryAddress : '',
          deliveryInstructions: orderType === 'delivery' ? deliveryInstructions : '',
          deliveryZoneId: orderType === 'delivery' ? selectedZoneId || null : null,
          customerLat: orderType === 'delivery' && customerCoords ? customerCoords.lat : null,
          customerLng: orderType === 'delivery' && customerCoords ? customerCoords.lng : null,
          specialInstructions,
          paymentChoice,
          items: items.map((it) => ({
            productId: it.product.id,
            quantity: it.quantity,
            servingUnit: it.servingUnit,
          })),
        }),
      });
      const json = await res.json();
      if (res.status === 401) {
        router.push(`/login?next=/customer?tab=cart`);
        return;
      }
      if (!res.ok) {
        setError(json.error || 'Could not place order. Please review details and try again.');
        return;
      }

      clearCart();
      const routedNames = (json.departmentOrders || [])
        .map((d: { departmentName: string }) => d.departmentName)
        .join(' & ');

      if (json.requiresPaymentVerification && json.paymentGateway) {
        setGatewaySession({
          orderId: json.orderId,
          entityRef: json.orderRef,
          businessName: business.businessName,
          amount: json.totalAmount,
          currency,
          provider: 'paystack',
          gatewayRef: json.paymentGateway.reference,
          mode: json.paymentGateway.mode,
          authorizationUrl: json.paymentGateway.authorizationUrl,
          requiresExternalRedirect: json.paymentGateway.requiresExternalRedirect,
          instructions: json.paymentGateway.instructions,
        });
      } else if (paymentChoice === 'bank_transfer' && checkoutConfig?.defaultBankAccount) {
        setBankTransferModal({
          orderId: json.orderId,
          orderRef: json.orderRef,
          amount: json.totalAmount,
          bankAccount: checkoutConfig.defaultBankAccount,
        });
        setSenderNameInput(confirmName || customerName || '');
      } else if (paymentChoice === 'virtual_account') {
        const vaRes = await fetch('/api/customer/payments/virtual-account', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: json.orderId }),
        });
        const vaJson = await vaRes.json().catch(() => ({}));
        if (!vaRes.ok || !vaJson.virtualAccount) {
          setError(
            vaJson.error ||
              `Order ${json.orderRef} was created, but virtual bank account generation failed. Complete payment from My Orders.`
          );
          return;
        }
        setVirtualAccountInfo(vaJson.virtualAccount);
        setSubmittedBanner(`Order ${json.orderRef} submitted! Transfer exact amount to your dedicated virtual account below.`);
      } else {
        setSubmittedBanner(
          `Order ${json.orderRef} confirmed and sent to ${routedNames}! Added to Master Folio (${paymentChoice.replace(/_/g, ' ')}).`
        );
        onOrderSubmitted?.(json.orderRef);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-xs text-[var(--text-secondary)]">Ordering From</div>
          <Link href={`/b/${business.businessSlug}`} className="text-base font-bold text-sky-400 hover:underline">
            {business.businessName}
          </Link>
          <span className="ml-2 text-xs text-[var(--text-secondary)]">• {business.branchName}</span>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs font-semibold px-3 py-1 rounded-full bg-sky-500/15 text-sky-400">
            {totalCount} item{totalCount === 1 ? '' : 's'} in cart
          </span>
          <button
            type="button"
            onClick={clearCart}
            className="text-xs text-rose-400 hover:underline font-medium"
          >
            Clear Cart
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3.5 text-xs text-rose-400">{error}</div>
      )}

      <form onSubmit={handleConfirmOrder} className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left 2 Columns: Cart Items + Service & Payment Details */}
        <div className="lg:col-span-2 space-y-5">
          {/* Selected Items */}
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="font-bold text-sm flex items-center gap-2">
              <ShoppingBag className="w-4 h-4 text-sky-400" /> Selected Products ({items.length} line{items.length > 1 ? 's' : ''})
            </h3>
            <div className="divide-y divide-[var(--border-subtle)]">
              {items.map(({ product, quantity }) => (
                <div key={product.id} className="py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <img
                      src={resolveMenuImage(product)}
                      alt={product.name}
                      className="w-14 h-14 rounded-xl object-cover shrink-0 border border-[var(--border-subtle)]"
                    />
                    <div className="min-w-0">
                      <div className="font-semibold text-sm truncate">{product.name}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {product.department_name} • {formatMoney(product.selling_price, currency)} / {product.unit}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <div className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1">
                      <button
                        type="button"
                        onClick={() => updateQuantity(product.id, -1)}
                        className="p-0.5 hover:text-rose-400"
                        aria-label="Decrease quantity"
                      >
                        <Minus className="w-3.5 h-3.5" />
                      </button>
                      <span className="text-xs font-bold tabular-nums w-5 text-center">{quantity}</span>
                      <button
                        type="button"
                        onClick={() => updateQuantity(product.id, 1)}
                        className="p-0.5 hover:text-emerald-400"
                        aria-label="Increase quantity"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="text-sm font-bold tabular-nums w-24 text-right">
                      {formatMoney(product.selling_price * quantity, currency)}
                    </div>
                    <button
                      type="button"
                      onClick={() => removeItem(product.id)}
                      className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-rose-400"
                      title="Remove item"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Service Method */}
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
            <h3 className="font-bold text-sm">1. Choose Service Method</h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
              {[
                { id: 'dine_in', label: 'Dine-In', sub: 'Table service', icon: <Utensils className="w-4 h-4" /> },
                { id: 'room_service', label: 'Room Service', sub: 'Verified stay', icon: <BedDouble className="w-4 h-4" /> },
                { id: 'takeaway', label: 'Takeaway', sub: 'Self pickup', icon: <ShoppingBag className="w-4 h-4" /> },
                ...(business.supportsDelivery
                  ? [
                      {
                        id: 'delivery',
                        label: 'Delivery',
                        sub: `+${formatMoney(business.deliveryFee, currency)}`,
                        icon: <Truck className="w-4 h-4" />,
                      },
                    ]
                  : []),
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setOrderType(opt.id as typeof orderType)}
                  className={`p-3 rounded-xl border text-left space-y-1 transition ${
                    orderType === opt.id
                      ? 'border-sky-500 bg-sky-500/15 text-sky-400'
                      : 'border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)]'
                  }`}
                >
                  <div>{opt.icon}</div>
                  <div className="font-semibold">{opt.label}</div>
                  <div className="text-[11px] text-[var(--text-secondary)]">{opt.sub}</div>
                </button>
              ))}
            </div>

            {orderType === 'dine_in' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-1">
                {departments.length > 0 && (
                  <div>
                    <label className="block text-[var(--text-secondary)] mb-1">Venue / Dining Area</label>
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-secondary)]">
                      {departments.filter((d) => d.type === 'kitchen' || d.type === 'bar').map((d) => d.name).join(' • ') ||
                        business.businessName}
                    </div>
                  </div>
                )}
                <div>
                  <label className="block text-[var(--text-secondary)] mb-1">Select Available Table *</label>
                  {tables.length > 0 ? (
                    <select
                      value={selectedTableId}
                      onChange={(e) => {
                        setSelectedTableId(e.target.value);
                        const tbl = tables.find((t) => t.id === e.target.value);
                        setTableOrRoomLabel(tbl ? `Table ${tbl.table_number} (${tbl.zone})` : '');
                      }}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                    >
                      {tables.map((t) => (
                        <option key={t.id} value={t.id}>
                          Table {t.table_number} — {t.zone} ({t.capacity} seats)
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      value={tableOrRoomLabel}
                      onChange={(e) => setTableOrRoomLabel(e.target.value)}
                      placeholder="e.g. Table 5"
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                    />
                  )}
                </div>
              </div>
            )}

            {orderType === 'room_service' && (
              <div className="space-y-3 text-xs pt-1">
                {matchingActiveBookings.length > 0 ? (
                  <div>
                    <label className="block text-[var(--text-secondary)] mb-1">Verified Active Room Booking *</label>
                    <select
                      value={selectedRoomId}
                      onChange={(e) => {
                        setSelectedRoomId(e.target.value);
                        const rm = matchingActiveBookings.find((b) => b.room_id === e.target.value);
                        if (rm) setTableOrRoomLabel(`Room ${rm.room_number}`);
                      }}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                    >
                      {matchingActiveBookings.map((b) => (
                        <option key={b.id} value={b.room_id}>
                          Room {b.room_number} ({b.booking_ref} • {b.status.replace('_', ' ')})
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-amber-300 space-y-2">
                    <div>
                      No active room reservation detected on your account for <strong>{business.businessName}</strong>.
                      Enter your verified room number if booked under this phone/account:
                    </div>
                    <input
                      value={tableOrRoomLabel}
                      onChange={(e) => setTableOrRoomLabel(e.target.value)}
                      placeholder="e.g. Room 204"
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-[var(--text-primary)]"
                    />
                  </div>
                )}
              </div>
            )}

            {orderType === 'takeaway' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-1">
                <div>
                  <label className="block text-[var(--text-secondary)] mb-1">Pickup Full Name *</label>
                  <input
                    required
                    value={confirmName}
                    onChange={(e) => setConfirmName(e.target.value)}
                    placeholder="Your full name"
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-[var(--text-secondary)] mb-1">Phone Number *</label>
                  <input
                    required
                    value={confirmPhone}
                    onChange={(e) => setConfirmPhone(e.target.value)}
                    placeholder="+234 ..."
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                </div>
              </div>
            )}

            {orderType === 'delivery' && (
              <div className="space-y-3 text-xs pt-1">
                {deliveryZones.length > 0 && (
                  <div>
                    <label className="block text-[var(--text-secondary)] mb-1">Delivery Zone *</label>
                    <select
                      value={selectedZoneId}
                      onChange={(e) => setSelectedZoneId(e.target.value)}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                    >
                      {deliveryZones.map((z) => (
                        <option key={z.id} value={z.id}>
                          {z.name} — {formatMoney(Number(z.delivery_fee || 0), currency)} (~{z.estimated_delivery_minutes}m)
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (!navigator.geolocation) return;
                      navigator.geolocation.getCurrentPosition((pos) => {
                        setCustomerCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude });
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded-xl border border-sky-500/40 bg-sky-500/10 text-sky-300 px-3 py-1.5 text-[11px] font-semibold"
                  >
                    <MapPin className="w-3.5 h-3.5" />
                    {customerCoords ? 'GPS Location Pinned ✓' : 'Use My Current GPS Location (Optional)'}
                  </button>
                  {deliveryQuote && (
                    <span className={`text-[11px] font-semibold ${deliveryQuote.deliverable ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {deliveryQuote.deliverable
                        ? deliveryQuote.freeDeliveryApplied
                          ? 'Free Delivery Applied!'
                          : deliveryQuote.notice
                        : deliveryQuote.reason}
                    </span>
                  )}
                </div>
                {savedAddresses.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    <span className="text-[var(--text-secondary)] flex items-center gap-1">
                      <MapPin className="w-3 h-3 text-sky-400" /> Saved:
                    </span>
                    {savedAddresses.map((addr) => (
                      <button
                        key={addr}
                        type="button"
                        onClick={() => setDeliveryAddress(addr)}
                        className="px-2.5 py-1 rounded-full border border-[var(--border-subtle)] hover:border-sky-500 text-[11px]"
                      >
                        {addr}
                      </button>
                    ))}
                  </div>
                )}
                <div>
                  <label className="block text-[var(--text-secondary)] mb-1">Delivery Address *</label>
                  <input
                    required
                    value={deliveryAddress}
                    onChange={(e) => setDeliveryAddress(e.target.value)}
                    placeholder="Street address, apartment, estate, landmark..."
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-[var(--text-secondary)] mb-1">Delivery Instructions</label>
                  <input
                    value={deliveryInstructions}
                    onChange={(e) => setDeliveryInstructions(e.target.value)}
                    placeholder="Gate code, call upon arrival, security reception..."
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                </div>
              </div>
            )}

            <div className="text-xs">
              <label className="block text-[var(--text-secondary)] mb-1">Special Kitchen / Bar Instructions</label>
              <input
                value={specialInstructions}
                onChange={(e) => setSpecialInstructions(e.target.value)}
                placeholder="Spice level, allergies, extra ice, packaging note..."
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
          </div>

          {/* Payment Choice — Strictly Scoped to Methods Enabled by This Business */}
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="font-bold text-sm flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-sky-400" /> 2. Payment Method ({business.businessName})
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
              {[
                { key: 'paystack', id: 'online_paystack', label: 'Paystack Online (Card / Transfer)', sub: 'Verified instant online checkout' },
                {
                  key: 'bank_transfer',
                  id: 'bank_transfer',
                  label: 'Direct Bank Transfer',
                  sub: checkoutConfig?.defaultBankAccount
                    ? `${checkoutConfig.defaultBankAccount.bank_name} • ${checkoutConfig.defaultBankAccount.account_number}`
                    : 'Transfer to business bank account',
                },
                {
                  key: 'virtual_account',
                  id: 'virtual_account',
                  label: 'Dedicated Virtual Bank Account',
                  sub: 'Auto-reconciled unique NUBAN reference',
                },
                { key: 'cash', id: 'pay_at_restaurant', label: 'Pay at Restaurant / Table', sub: 'Settle via POS, transfer, or cash' },
                { key: 'cash', id: 'pay_at_counter', label: 'Pay at Counter / Pickup', sub: 'Pay accountant or cashier directly' },
                ...(orderType === 'delivery' && (deliveryQuote?.allowCashOnDelivery ?? true)
                  ? [
                      {
                        key: 'cash',
                        id: 'pay_on_delivery',
                        label: 'Cash on Delivery (Rider Collects)',
                        sub: 'Pay cash directly to assigned rider upon arrival',
                      },
                    ]
                  : []),
                ...(matchingActiveBookings.length > 0 || orderType === 'room_service'
                  ? [
                      {
                        key: 'charge_to_room',
                        id: 'charge_to_room',
                        label: 'Charge to Verified Hotel Room',
                        sub: 'Posts directly to your Master Room Folio',
                      },
                    ]
                  : []),
              ]
                .filter((pm) => {
                  if (!checkoutConfig) return pm.key !== 'virtual_account' && pm.key !== 'bank_transfer';
                  const row = checkoutConfig.methods.find((m) => m.key === pm.key);
                  return Boolean(row?.enabled);
                })
                .map((pm) => (
                  <button
                    key={pm.id}
                    type="button"
                    onClick={() => setPaymentChoice(pm.id as typeof paymentChoice)}
                    className={`p-3 rounded-xl border text-left transition ${
                      paymentChoice === pm.id
                        ? 'border-emerald-500 bg-emerald-500/10 text-emerald-400'
                        : 'border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)]'
                    }`}
                  >
                    <div className="font-semibold">{pm.label}</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">{pm.sub}</div>
                  </button>
                ))}
            </div>

            {paymentChoice === 'bank_transfer' && checkoutConfig?.defaultBankAccount && (
              <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3.5 text-xs space-y-1">
                <div className="font-bold text-sky-300">Destination Account ({business.businessName}):</div>
                <div>Bank: <strong>{checkoutConfig.defaultBankAccount.bank_name}</strong></div>
                <div>Account Name: <strong>{checkoutConfig.defaultBankAccount.account_name}</strong></div>
                <div>Account Number: <strong className="font-mono">{checkoutConfig.defaultBankAccount.account_number}</strong></div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  After clicking Confirm Order, you will submit your transfer reference for Accountant verification.
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Right Column: Order Summary */}
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 h-fit sticky top-20 space-y-4 text-xs">
          <h3 className="text-base font-bold">Order Summary</h3>
          <div className="rounded-xl bg-[var(--bg-elevated)] p-3 space-y-1">
            <div>
              <span className="text-[var(--text-secondary)]">Customer:</span>{' '}
              <strong>{confirmName || customerName || 'Guest'}</strong>
            </div>
            <div>
              <span className="text-[var(--text-secondary)]">Venue:</span> <strong>{business.businessName}</strong>
            </div>
            <div>
              <span className="text-[var(--text-secondary)]">Service:</span>{' '}
              <strong className="capitalize">{orderType.replace('_', ' ')}</strong>
            </div>
          </div>

          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
            <div className="flex justify-between text-[var(--text-secondary)]">
              <span>Items Subtotal</span>
              <span className="tabular-nums font-medium">{formatMoney(subtotal, currency)}</span>
            </div>
            <div className="flex justify-between text-[var(--text-secondary)]">
              <span>Service Charge ({business.serviceChargeRate}%)</span>
              <span className="tabular-nums">{formatMoney(serviceCharge, currency)}</span>
            </div>
            <div className="flex justify-between text-[var(--text-secondary)]">
              <span>VAT / Tax ({business.taxRate}%)</span>
              <span className="tabular-nums">{formatMoney(taxAmount, currency)}</span>
            </div>
            {orderType === 'delivery' && (
              <div className="flex justify-between text-[var(--text-secondary)]">
                <span>Delivery Charge</span>
                <span className="tabular-nums">{formatMoney(deliveryFee, currency)}</span>
              </div>
            )}
            <div className="flex justify-between text-base font-bold pt-2 border-t border-[var(--border-subtle)]">
              <span>Grand Total</span>
              <span className="tabular-nums text-emerald-400">{formatMoney(grandTotal, currency)}</span>
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-3 text-sm font-semibold disabled:opacity-50 transition"
          >
            {submitting ? 'Submitting Order...' : 'CONFIRM ORDER'}
            <ArrowRight className="w-4 h-4" />
          </button>
          <p className="text-[11px] text-[var(--text-secondary)] text-center">
            Food and drinks route automatically to Kitchen &amp; Bar and post to the Central Accountant dashboard.
          </p>
        </div>
      </form>

      {gatewaySession && (
        <PaymentVerificationModal
          session={gatewaySession}
          onVerified={(receiptNo) => {
            setSubmittedBanner(
              `Order ${gatewaySession.entityRef} paid & verified! Receipt: ${receiptNo}. Track progress live in My Orders.`
            );
            setGatewaySession(null);
            onOrderSubmitted?.(gatewaySession.entityRef);
          }}
          onClose={() => {
            setSubmittedBanner(
              `Order ${gatewaySession.entityRef} received cleanly! You can verify payment or pay at the counter from My Orders.`
            );
            setGatewaySession(null);
          }}
        />
      )}

      {bankTransferModal && (
        <div className="fixed inset-0 z-[75] flex items-center justify-center bg-black/65 p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const trfRes = await fetch('/api/customer/payments/bank-transfer', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  orderId: bankTransferModal.orderId,
                  bankAccountId: bankTransferModal.bankAccount.id,
                  transferReference: transferRefInput,
                  senderName: senderNameInput,
                }),
              });
              const trfJson = await trfRes.json();
              setBankTransferModal(null);
              if (trfRes.ok) {
                setSubmittedBanner(
                  `Order ${bankTransferModal.orderRef} submitted! Transfer ${trfJson.submissionRef} is Awaiting Accountant Verification.`
                );
                onOrderSubmitted?.(bankTransferModal.orderRef);
              } else {
                setError(trfJson.error || 'Could not submit bank transfer confirmation.');
              }
            }}
            className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 text-xs shadow-2xl"
          >
            <h3 className="text-base font-bold">Complete Bank Transfer ({bankTransferModal.orderRef})</h3>
            <div className="rounded-xl bg-[var(--bg-elevated)] p-4 space-y-1.5">
              <div>Bank: <strong>{bankTransferModal.bankAccount.bank_name}</strong></div>
              <div>Account Name: <strong>{bankTransferModal.bankAccount.account_name}</strong></div>
              <div>Account Number: <strong className="font-mono text-sky-400">{bankTransferModal.bankAccount.account_number}</strong></div>
              <div>Amount to Pay: <strong className="text-emerald-400 text-sm">{formatMoney(bankTransferModal.amount, business?.currency || 'NGN')}</strong></div>
            </div>
            <input
              required
              placeholder="Your Bank Transfer Reference / Session ID *"
              value={transferRefInput}
              onChange={(e) => setTransferRefInput(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              required
              placeholder="Sender Account Name *"
              value={senderNameInput}
              onChange={(e) => setSenderNameInput(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setBankTransferModal(null)} className="px-4 py-2 rounded-xl border border-[var(--border-subtle)]">
                Pay Later
              </button>
              <button type="submit" className="px-4 py-2 rounded-xl bg-emerald-600 text-white font-semibold">
                Submit Transfer Confirmation
              </button>
            </div>
          </form>
        </div>
      )}

      {virtualAccountInfo && (
        <div className="fixed inset-0 z-[75] flex items-center justify-center bg-black/65 p-4" onClick={() => setVirtualAccountInfo(null)}>
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-3 text-xs" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-bold">Dedicated Virtual Bank Account</h3>
            <div className="rounded-xl bg-[var(--bg-elevated)] p-4 space-y-1.5">
              <div>Bank: <strong>{virtualAccountInfo.bank_name}</strong></div>
              <div>Account Number: <strong className="font-mono text-base text-sky-400">{virtualAccountInfo.account_number}</strong></div>
              <div>Account Name: <strong>{virtualAccountInfo.account_name}</strong></div>
              <div>Reference: <strong className="font-mono">{virtualAccountInfo.transaction_ref}</strong></div>
              <div>Amount: <strong className="text-emerald-400">{formatMoney(virtualAccountInfo.expected_amount, business?.currency || 'NGN')}</strong></div>
            </div>
            <button type="button" onClick={() => setVirtualAccountInfo(null)} className="w-full py-2 rounded-xl bg-sky-600 text-white font-semibold">
              Done — Track Order
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
