import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { getAuthSecret } from '@/lib/auth/crypto';

export interface LiveFinancialEvent {
  type:
    | 'folio_charge'
    | 'payment'
    | 'refund'
    | 'reservation'
    | 'order_status'
    | 'shift_closed'
    | 'shift_schedule_updated'
    | 'delivery_update'
    | 'rider_location';
  businessId: string;
  branchId?: string;
  departmentId?: string;
  departmentName?: string;
  customerId?: string;
  riderId?: string;
  reference?: string;
  amount?: number;
  summary: string;
  timestamp: string;
}

const g = globalThis as unknown as { __hosLiveBus?: EventEmitter };

function getBus(): EventEmitter {
  if (!g.__hosLiveBus) {
    g.__hosLiveBus = new EventEmitter();
    g.__hosLiveBus.setMaxListeners(200);
  }
  return g.__hosLiveBus;
}

function hmacTopicToken(scopeKey: string): string {
  return crypto.createHmac('sha256', getAuthSecret()).update(scopeKey).digest('hex').slice(0, 28);
}

export function getRealtimeTopicForBusiness(businessId: string): string {
  return `hos-biz-${hmacTopicToken(`biz:${businessId}`)}`;
}

export function getRealtimeTopicForBranch(businessId: string, branchId: string): string {
  return `hos-br-${hmacTopicToken(`br:${businessId}:${branchId}`)}`;
}

export function getRealtimeTopicForDepartment(businessId: string, departmentId: string): string {
  return `hos-dept-${hmacTopicToken(`dept:${businessId}:${departmentId}`)}`;
}

export function getRealtimeTopicForCustomer(customerId: string): string {
  return `hos-cust-${hmacTopicToken(`cust:${customerId}`)}`;
}

export function getRealtimeTopicForRider(riderId: string): string {
  return `hos-rider-${hmacTopicToken(`rider:${riderId}`)}`;
}

function publishToSupabaseRealtimeBroadcast(event: LiveFinancialEvent): void {
  if (process.env.NODE_ENV === 'test' && process.env.ENABLE_SUPABASE_REALTIME_IN_TESTS !== 'true') {
    return;
  }
  const sbUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/$/, '');
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!sbUrl || !serviceKey || sbUrl.includes('[YOUR-') || serviceKey.startsWith('replace-')) {
    return;
  }

  const topics = new Set<string>([getRealtimeTopicForBusiness(event.businessId)]);
  if (event.branchId) {
    topics.add(getRealtimeTopicForBranch(event.businessId, event.branchId));
  }
  if (event.departmentId) {
    topics.add(getRealtimeTopicForDepartment(event.businessId, event.departmentId));
  }
  if (event.customerId) {
    topics.add(getRealtimeTopicForCustomer(event.customerId));
  }
  if (event.riderId) {
    topics.add(getRealtimeTopicForRider(event.riderId));
  }

  // Broadcast ONLY minimal non-PII invalidation signals (clients re-fetch authorized data over authenticated APIs)
  const payload = {
    type: event.type,
    ts: event.timestamp,
    hasUpdate: true,
  };

  const messages = Array.from(topics).map((topic) => ({
    topic,
    event: 'hospitality_update',
    payload,
  }));

  void fetch(`${sbUrl}/realtime/v1/api/broadcast`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ messages }),
    signal: AbortSignal.timeout(4000),
  }).catch(() => {
    // Non-fatal: SSE / visibility-aware polling acts as fallback if broadcast request fails
  });
}

export function emitBusinessEvent(event: LiveFinancialEvent): void {
  getBus().emit(`biz:${event.businessId}`, event);
  publishToSupabaseRealtimeBroadcast(event);
}

export function subscribeBusinessEvents(
  businessId: string,
  handler: (event: LiveFinancialEvent) => void
): () => void {
  const bus = getBus();
  const channel = `biz:${businessId}`;
  bus.on(channel, handler);
  return () => {
    bus.off(channel, handler);
  };
}
