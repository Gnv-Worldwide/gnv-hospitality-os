import type { DbClient } from '@/lib/db/client';
import { newId } from '@/lib/db/client';
import { DomainError, generateRef, safeJsonParse } from '@/lib/utils/format';
import { recordAuditLog } from './audit';

export function normalizePhone(rawPhone: string): string {
  const cleaned = rawPhone.trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('00')) return `+${cleaned.slice(2)}`;
  // Convert standard Nigerian 11-digit local numbers (e.g. 0803..., 0812..., 0701..., 0901..., 0912...) to +234
  if (/^0[789][01]\d{8}$/.test(cleaned)) {
    return `+234${cleaned.slice(1)}`;
  }
  // Convert 234803... (without leading +) to +234803...
  if (/^234[789][01]\d{8}$/.test(cleaned)) {
    return `+${cleaned}`;
  }
  return cleaned;
}

export function validateAndNormalizePhone(
  rawPhone: string
): { valid: boolean; normalized: string; error?: string } {
  const raw = String(rawPhone || '').trim();
  if (!raw) {
    return { valid: false, normalized: '', error: 'Phone number is required' };
  }
  // Reject alphabetic characters or unexpected symbols
  if (/[a-zA-Z]/.test(raw) || !/^[+\d\s\-().]+$/.test(raw)) {
    return {
      valid: false,
      normalized: '',
      error: 'Phone number contains invalid characters. Use digits and an optional country code (e.g. +2348031234567).',
    };
  }
  const normalized = normalizePhone(raw);
  const digits = normalized.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return {
      valid: false,
      normalized: '',
      error: 'Enter a valid Nigerian or international phone number (7 to 15 digits with country code, e.g. +2348031234567).',
    };
  }
  if (/^0+$/.test(digits) || new Set(digits.split('')).size <= 1) {
    return {
      valid: false,
      normalized: '',
      error: 'Please enter a valid reachable phone number.',
    };
  }
  const e164 = normalized.startsWith('+') ? `+${digits}` : `+${digits}`;
  // Preserve explicit Nigerian local format conversion or E.164 international format
  return {
    valid: true,
    normalized: normalized.startsWith('+') ? e164 : normalized,
  };
}

function phoneMatchVariants(rawPhone: string): string[] {
  const norm = normalizePhone(rawPhone);
  if (!norm) return [];
  const digits = norm.replace(/\D/g, '');
  const variants = new Set<string>([norm, digits]);
  // Match local leading-zero (e.g. 08031234567) with international (+2348031234567) via last 10 digits
  if (digits.length >= 10) {
    variants.add(digits.slice(-10));
  }
  return Array.from(variants);
}

export async function findTenantCustomers(
  db: DbClient,
  businessId: string,
  query: string
): Promise<Array<Record<string, unknown>>> {
  const trimmed = query.trim();
  if (!trimmed) {
    return (await db
      .prepare(
        `SELECT DISTINCT c.*
         FROM customers c
         WHERE c.business_id = ?
            OR c.id IN (SELECT DISTINCT customer_id FROM reservations WHERE business_id = ? AND customer_id IS NOT NULL)
            OR c.id IN (SELECT DISTINCT customer_id FROM orders WHERE business_id = ? AND customer_id IS NOT NULL)
            OR c.id IN (SELECT DISTINCT customer_id FROM customer_folios WHERE business_id = ? AND customer_id IS NOT NULL)
         ORDER BY c.created_at DESC LIMIT 40`
      )
      .all(businessId, businessId, businessId, businessId)) as Array<Record<string, unknown>>;
  }

  const variants = phoneMatchVariants(trimmed);
  const like = `%${trimmed.toLowerCase()}%`;
  const last10 = variants.find((v) => v.length === 10) || trimmed.replace(/\D/g, '');
  const phoneLike = last10.length >= 5 ? `%${last10}` : like;

  return (await db
    .prepare(
      `SELECT DISTINCT c.*
       FROM customers c
       WHERE (
         c.business_id = ?
         OR c.id IN (SELECT DISTINCT customer_id FROM reservations WHERE business_id = ? AND customer_id IS NOT NULL)
         OR c.id IN (SELECT DISTINCT customer_id FROM orders WHERE business_id = ? AND customer_id IS NOT NULL)
         OR c.id IN (SELECT DISTINCT customer_id FROM customer_folios WHERE business_id = ? AND customer_id IS NOT NULL)
       )
       AND (
         LOWER(c.full_name) LIKE ?
         OR LOWER(c.email) LIKE ?
         OR LOWER(COALESCE(c.customer_ref, '')) LIKE ?
         OR c.phone_normalized = ?
         OR c.phone_normalized LIKE ?
         OR REPLACE(REPLACE(c.phone, ' ', ''), '-', '') LIKE ?
       )
       ORDER BY c.created_at DESC LIMIT 25`
    )
    .all(
      businessId,
      businessId,
      businessId,
      businessId,
      like,
      like,
      like,
      normalizePhone(trimmed),
      phoneLike,
      phoneLike
    )) as Array<Record<string, unknown>>;
}

export async function findExistingCustomerByPhoneForBusiness(
  db: DbClient,
  businessId: string,
  phone: string
): Promise<Record<string, unknown> | undefined> {
  const variants = phoneMatchVariants(phone);
  if (variants.length === 0) return undefined;

  const norm = normalizePhone(phone);
  const tail10 = variants.find((v) => v.length === 10) || '';

  return (await db
    .prepare(
      `SELECT DISTINCT c.*
       FROM customers c
       WHERE (
         c.business_id = ?
         OR c.id IN (SELECT DISTINCT customer_id FROM reservations WHERE business_id = ? AND customer_id IS NOT NULL)
         OR c.id IN (SELECT DISTINCT customer_id FROM orders WHERE business_id = ? AND customer_id IS NOT NULL)
         OR c.id IN (SELECT DISTINCT customer_id FROM customer_folios WHERE business_id = ? AND customer_id IS NOT NULL)
       )
       AND (
         c.phone_normalized = ?
         OR (? != '' AND (c.phone_normalized LIKE '%' || ? OR REPLACE(REPLACE(c.phone, ' ', ''), '-', '') LIKE '%' || ?))
       )
       LIMIT 1`
    )
    .get(businessId, businessId, businessId, businessId, norm, tail10, tail10, tail10)) as
    | Record<string, unknown>
    | undefined;
}

export async function registerPropertyCustomer(
  db: DbClient,
  params: {
    businessId: string;
    branchId?: string | null;
    fullName: string;
    phone: string;
    email?: string;
    address?: string;
    dateOfBirth?: string;
    preferences?: Record<string, unknown>;
    consentMarketing?: boolean;
    actorUserId: string;
    actorName: string;
  }
): Promise<{ customer: Record<string, unknown>; alreadyExisted: boolean }> {
  const fullName = params.fullName.trim();
  const phone = params.phone.trim();
  if (!fullName || !phone) {
    throw new DomainError('Customer full name and phone number are required', 400);
  }

  const existing = await findExistingCustomerByPhoneForBusiness(db, params.businessId, phone);
  if (existing) {
    return { customer: existing, alreadyExisted: true };
  }

  const id = newId('cus');
  const customerRef = generateRef('CUS');
  const phoneNormalized = normalizePhone(phone);

  await db
    .prepare(
      `INSERT INTO customers
       (id, customer_ref, business_id, full_name, email, phone, phone_normalized, address, date_of_birth, preferences_json, consent_marketing, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
    )
    .run(
      id,
      customerRef,
      params.businessId,
      fullName,
      (params.email || '').trim().toLowerCase(),
      phone,
      phoneNormalized,
      (params.address || '').trim(),
      (params.dateOfBirth || '').trim(),
      JSON.stringify(params.preferences || {}),
      params.consentMarketing ? 1 : 0
    );

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: params.branchId ?? null,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'customer_registered',
    entityType: 'customer',
    entityId: id,
    newValue: { customerRef, fullName, phone },
  });

  const created = (await db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id)) as Record<string, unknown>;
  return { customer: created, alreadyExisted: false };
}

export async function getCustomerHistoryForBusiness(
  db: DbClient,
  params: {
    businessId: string;
    customerId: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const customer = (await db
    .prepare(
      `SELECT c.* FROM customers c
       WHERE c.id = ?
         AND (
           c.business_id = ?
           OR c.id IN (SELECT customer_id FROM reservations WHERE business_id = ? AND customer_id = ?)
           OR c.id IN (SELECT customer_id FROM orders WHERE business_id = ? AND customer_id = ?)
           OR c.id IN (SELECT customer_id FROM customer_folios WHERE business_id = ? AND customer_id = ?)
         )`
    )
    .get(
      params.customerId,
      params.businessId,
      params.businessId,
      params.customerId,
      params.businessId,
      params.customerId,
      params.businessId,
      params.customerId
    )) as Record<string, unknown> | undefined;

  if (!customer) {
    throw new DomainError('Customer profile not found in this business', 404);
  }

  const reservations = await db
    .prepare(
      `SELECT r.*, rm.room_number, rc.name AS room_category, br.name AS branch_name
       FROM reservations r
       JOIN rooms rm ON rm.id = r.room_id
       JOIN room_categories rc ON rc.id = rm.category_id
       JOIN branches br ON br.id = r.branch_id
       WHERE r.business_id = ? AND r.customer_id = ?
       ORDER BY r.created_at DESC LIMIT 30`
    )
    .all(params.businessId, params.customerId);

  const orders = await db
    .prepare(
      `SELECT o.*, br.name AS branch_name,
              (SELECT GROUP_CONCAT(oi.quantity || 'x ' || oi.product_name, ', ') FROM order_items oi WHERE oi.order_id = o.id) AS items_summary,
              (SELECT GROUP_CONCAT(DISTINCT d.name) FROM department_orders dq JOIN departments d ON d.id = dq.department_id WHERE dq.order_id = o.id) AS departments_summary
       FROM orders o
       JOIN branches br ON br.id = o.branch_id
       WHERE o.business_id = ? AND o.customer_id = ?
       ORDER BY o.created_at DESC LIMIT 40`
    )
    .all(params.businessId, params.customerId);

  const folios = (await db
    .prepare(
      `SELECT f.*, br.name AS branch_name
       FROM customer_folios f
       JOIN branches br ON br.id = f.branch_id
       WHERE f.business_id = ? AND f.customer_id = ?
       ORDER BY f.created_at DESC LIMIT 20`
    )
    .all(params.businessId, params.customerId)) as Array<Record<string, unknown>>;

  const payments = await db
    .prepare(
      `SELECT p.*, u.full_name AS collector_name
       FROM payments p
       LEFT JOIN users u ON u.id = p.recorded_by_user_id
       WHERE p.business_id = ?
         AND (
           p.order_id IN (SELECT id FROM orders WHERE business_id = ? AND customer_id = ?)
           OR p.reservation_id IN (SELECT id FROM reservations WHERE business_id = ? AND customer_id = ?)
           OR p.folio_id IN (SELECT id FROM customer_folios WHERE business_id = ? AND customer_id = ?)
         )
       ORDER BY p.created_at DESC LIMIT 50`
    )
    .all(
      params.businessId,
      params.businessId,
      params.customerId,
      params.businessId,
      params.customerId,
      params.businessId,
      params.customerId
    );

  const outstandingBalance = folios.reduce((acc, f) => acc + Number(f.balance_due || 0), 0);

  await recordAuditLog(db, {
    businessId: params.businessId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'customer_profile_accessed',
    entityType: 'customer',
    entityId: params.customerId,
  });

  return {
    customer: {
      ...customer,
      preferences: safeJsonParse<Record<string, unknown>>(customer.preferences_json, {}),
    } as Record<string, unknown> & { preferences: Record<string, unknown> },
    reservations,
    orders,
    folios,
    payments,
    outstandingBalance,
    visitCount: reservations.length + orders.length,
  };
}
