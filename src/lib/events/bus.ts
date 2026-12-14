import { EventEmitter } from 'node:events';

export interface LiveFinancialEvent {
  type: 'folio_charge' | 'payment' | 'refund' | 'reservation' | 'order_status' | 'shift_closed';
  businessId: string;
  branchId?: string;
  departmentName?: string;
  reference?: string;
  amount?: number;
  summary: string;
  timestamp: string;
}

const g = globalThis as unknown as { __hosLiveBus?: EventEmitter };

function getBus(): EventEmitter {
  if (!g.__hosLiveBus) {
    g.__hosLiveBus = new EventEmitter();
    g.__hosLiveBus.setMaxListeners(100);
  }
  return g.__hosLiveBus;
}

export function emitBusinessEvent(event: LiveFinancialEvent): void {
  getBus().emit(`biz:${event.businessId}`, event);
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
