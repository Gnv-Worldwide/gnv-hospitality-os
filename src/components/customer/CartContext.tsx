'use client';

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

export interface CartBusinessMeta {
  businessId: string;
  businessSlug: string;
  businessName: string;
  branchId: string;
  branchName: string;
  currency: string;
  taxRate: number;
  serviceChargeRate: number;
  supportsDelivery: boolean;
  deliveryFee: number;
}

export interface CartProductInput {
  id: string;
  name: string;
  selling_price: number;
  unit: string;
  image_url?: string;
  department_id: string;
  department_name: string;
  department_type: string;
  category_name?: string;
  product_type?: string;
  is_fractional?: number;
  bottle_volume_ml?: number;
  serving_size_ml?: number;
}

export interface CartItem {
  product: CartProductInput;
  quantity: number;
  servingUnit: string;
}

export interface PendingCartConflict {
  currentBusinessName: string;
  isSameBusinessBranchSwitch?: boolean;
  nextBusiness: CartBusinessMeta;
  itemsToAdd: Array<{ product: CartProductInput; quantity: number }>;
}

interface CartContextValue {
  business: CartBusinessMeta | null;
  items: CartItem[];
  totalCount: number;
  subtotal: number;
  taxAmount: number;
  serviceCharge: number;
  totalWithCharges: number;
  recentlyViewed: string[];
  pendingConflict: PendingCartConflict | null;
  addToCart: (business: CartBusinessMeta, product: CartProductInput, delta?: number) => void;
  setCartItemsForBusiness: (business: CartBusinessMeta, newItems: Array<{ product: CartProductInput; quantity: number }>) => void;
  confirmReplaceCart: () => void;
  cancelReplaceCart: () => void;
  updateQuantity: (productId: string, delta: number) => void;
  removeItem: (productId: string) => void;
  clearCart: () => void;
  recordViewedBusiness: (slug: string) => void;
}

export function buildPendingCartConflict(
  business: CartBusinessMeta | null,
  items: CartItem[],
  nextBusiness: CartBusinessMeta,
  itemsToAdd: Array<{ product: CartProductInput; quantity: number }>
): PendingCartConflict | null {
  if (
    business &&
    items.length > 0 &&
    (business.businessId !== nextBusiness.businessId ||
      (business.branchId && nextBusiness.branchId && business.branchId !== nextBusiness.branchId))
  ) {
    const sameBiz = business.businessId === nextBusiness.businessId;
    return {
      currentBusinessName: sameBiz
        ? `${business.businessName} — ${business.branchName}`
        : business.businessName,
      isSameBusinessBranchSwitch: sameBiz,
      nextBusiness,
      itemsToAdd,
    };
  }
  return null;
}

export function CartConflictModal({
  conflict,
  onCancel,
  onConfirm,
}: {
  conflict: PendingCartConflict;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl">
        <h3 className="text-base font-bold">
          {conflict.isSameBusinessBranchSwitch ? 'Switch branch cart?' : 'Start a new cart?'}
        </h3>
        <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
          Your cart currently contains items from <strong>{conflict.currentBusinessName}</strong>.{' '}
          {conflict.isSameBusinessBranchSwitch
            ? 'Orders cannot mix items from different branch locations. Replace your current cart with items from '
            : 'Orders cannot mix products from different businesses. Replace your current cart with items from '}
          <strong>
            {conflict.isSameBusinessBranchSwitch
              ? `${conflict.nextBusiness.businessName} — ${conflict.nextBusiness.branchName}`
              : conflict.nextBusiness.businessName}
          </strong>
          ?
        </p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 rounded-xl border border-[var(--border-subtle)] text-xs font-medium"
          >
            Keep Current Cart
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
          >
            Replace Cart
          </button>
        </div>
      </div>
    </div>
  );
}

const CART_STORAGE_KEY = 'hos_customer_cart_v1';
const RECENT_STORAGE_KEY = 'hos_recently_viewed_v1';

const CartContext = createContext<CartContextValue | null>(null);

export function resolveMenuImage(item: {
  image_url?: string;
  imageUrl?: string;
  product_type?: string;
  category_name?: string;
  department_type?: string;
}): string {
  const explicit = item.image_url || item.imageUrl;
  if (explicit && explicit.trim()) return explicit;
  const cat = (item.category_name || '').toLowerCase();
  const pt = (item.product_type || '').toLowerCase();
  if (pt === 'beverage' || item.department_type === 'bar') {
    if (cat.includes('cocktail')) return '/images/drink-cocktail.svg';
    if (cat.includes('spirit')) return '/images/drink-spirit.svg';
    if (cat.includes('wine')) return '/images/drink-wine.svg';
    if (cat.includes('juice')) return '/images/drink-juice.svg';
    return '/images/drink-soft.svg';
  }
  if (pt === 'service') return '/images/service-laundry.svg';
  if (cat.includes('grill') || cat.includes('suya')) return '/images/food-grill.svg';
  if (cat.includes('soup') || cat.includes('swallow')) return '/images/food-soup.svg';
  if (cat.includes('snack')) return '/images/food-snack.svg';
  if (cat.includes('dessert')) return '/images/food-dessert.svg';
  return '/images/food-rice.svg';
}

export function resolveRoomImage(images?: string[], categoryName?: string): string {
  if (images && images.length > 0 && images[0]) return images[0];
  if ((categoryName || '').toLowerCase().includes('suite')) return '/images/room-suite.svg';
  return '/images/room-deluxe.svg';
}

export function CustomerCartProvider({ children }: { children: React.ReactNode }) {
  const [business, setBusiness] = useState<CartBusinessMeta | null>(null);
  const [items, setItems] = useState<CartItem[]>([]);
  const [recentlyViewed, setRecentlyViewed] = useState<string[]>([]);
  const [pendingConflict, setPendingConflict] = useState<PendingCartConflict | null>(null);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    try {
      const rawCart = localStorage.getItem(CART_STORAGE_KEY);
      if (rawCart) {
        const parsed = JSON.parse(rawCart) as { business: CartBusinessMeta | null; items: CartItem[] };
        if (parsed && Array.isArray(parsed.items)) {
          setBusiness(parsed.business || null);
          setItems(parsed.items);
        }
      }
      const rawRecent = localStorage.getItem(RECENT_STORAGE_KEY);
      if (rawRecent) {
        const parsedRecent = JSON.parse(rawRecent);
        if (Array.isArray(parsedRecent)) setRecentlyViewed(parsedRecent);
      }
    } catch {
      // ignore corrupted storage
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(CART_STORAGE_KEY, JSON.stringify({ business, items }));
    } catch {
      // ignore storage quota errors
    }
  }, [business, items, hydrated]);

  const recordViewedBusiness = useCallback((slug: string) => {
    if (!slug) return;
    setRecentlyViewed((prev) => {
      const next = [slug, ...prev.filter((s) => s !== slug)].slice(0, 8);
      try {
        localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const addToCart = useCallback(
    (nextBusiness: CartBusinessMeta, product: CartProductInput, delta = 1) => {
      const conflict = buildPendingCartConflict(business, items, nextBusiness, [
        { product, quantity: Math.max(1, delta) },
      ]);
      if (conflict) {
        setPendingConflict(conflict);
        return;
      }

      setBusiness(nextBusiness);
      setItems((prev) => {
        const idx = prev.findIndex((i) => i.product.id === product.id);
        if (idx === -1) {
          if (delta <= 0) return prev;
          return [...prev, { product, quantity: delta, servingUnit: product.unit || 'unit' }];
        }
        const nextQty = prev[idx].quantity + delta;
        if (nextQty <= 0) {
          const filtered = prev.filter((i) => i.product.id !== product.id);
          if (filtered.length === 0) setBusiness(null);
          return filtered;
        }
        return prev.map((it, i) => (i === idx ? { ...it, quantity: nextQty } : it));
      });
    },
    [business, items.length]
  );

  const setCartItemsForBusiness = useCallback(
    (nextBusiness: CartBusinessMeta, newItems: Array<{ product: CartProductInput; quantity: number }>) => {
      if (newItems.length === 0) return;
      const conflict = buildPendingCartConflict(business, items, nextBusiness, newItems);
      if (conflict) {
        setPendingConflict(conflict);
        return;
      }
      setBusiness(nextBusiness);
      setItems(
        newItems.map((n) => ({
          product: n.product,
          quantity: Math.max(1, n.quantity),
          servingUnit: n.product.unit || 'unit',
        }))
      );
    },
    [business, items.length]
  );

  const confirmReplaceCart = useCallback(() => {
    if (!pendingConflict) return;
    setBusiness(pendingConflict.nextBusiness);
    setItems(
      pendingConflict.itemsToAdd.map((n) => ({
        product: n.product,
        quantity: Math.max(1, n.quantity),
        servingUnit: n.product.unit || 'unit',
      }))
    );
    setPendingConflict(null);
  }, [pendingConflict]);

  const cancelReplaceCart = useCallback(() => {
    setPendingConflict(null);
  }, []);

  const updateQuantity = useCallback((productId: string, delta: number) => {
    setItems((prev) => {
      const next = prev
        .map((it) => (it.product.id === productId ? { ...it, quantity: it.quantity + delta } : it))
        .filter((it) => it.quantity > 0);
      if (next.length === 0) setBusiness(null);
      return next;
    });
  }, []);

  const removeItem = useCallback((productId: string) => {
    setItems((prev) => {
      const next = prev.filter((it) => it.product.id !== productId);
      if (next.length === 0) setBusiness(null);
      return next;
    });
  }, []);

  const clearCart = useCallback(() => {
    setItems([]);
    setBusiness(null);
  }, []);

  const totalCount = items.reduce((acc, it) => acc + it.quantity, 0);
  const subtotal = items.reduce((acc, it) => acc + it.product.selling_price * it.quantity, 0);
  const taxRate = business?.taxRate || 0;
  const serviceRate = business?.serviceChargeRate || 0;
  const taxAmount = Math.round(subtotal * (taxRate / 100) * 100) / 100;
  const serviceCharge = Math.round(subtotal * (serviceRate / 100) * 100) / 100;
  const totalWithCharges = Math.round((subtotal + taxAmount + serviceCharge) * 100) / 100;

  return (
    <CartContext.Provider
      value={{
        business,
        items,
        totalCount,
        subtotal,
        taxAmount,
        serviceCharge,
        totalWithCharges,
        recentlyViewed,
        pendingConflict,
        addToCart,
        setCartItemsForBusiness,
        confirmReplaceCart,
        cancelReplaceCart,
        updateQuantity,
        removeItem,
        clearCart,
        recordViewedBusiness,
      }}
    >
      {children}
      {pendingConflict && (
        <CartConflictModal
          conflict={pendingConflict}
          onCancel={cancelReplaceCart}
          onConfirm={confirmReplaceCart}
        />
      )}
    </CartContext.Provider>
  );
}

export function useCustomerCart(): CartContextValue {
  const ctx = useContext(CartContext);
  if (!ctx) {
    throw new Error('useCustomerCart must be used within CustomerCartProvider');
  }
  return ctx;
}
