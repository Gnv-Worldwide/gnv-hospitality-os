import ExcelJS from 'exceljs';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { encryptSecret } from '@/lib/auth/crypto';
import { recordAuditLog } from '@/lib/domain/audit';
import { canExecuteRemoteGatewayApi, getPaymentGatewayAdapter, type GatewayConfigRow } from '@/lib/payments/providers';
import { resolvePlatformGatewayCredentials } from '@/lib/saas/subscriptions';
import { buildSqlBusinessScopeFilter } from '@/lib/auth/platform-rbac';
import { DomainError, generateRef } from '@/lib/utils/format';

export interface CurrencyRevenueSummary {
  currency: string;
  totalRevenueCollected: number;
  revenueThisMonth: number;
  revenueThisYear: number;
  arr: number;
  mrr: number;
  refundsTotal: number;
  gatewayRefundsCompleted: number;
  manualAdjustmentsCompleted: number;
  pendingGatewayRefundsAmount: number;
  failedGatewayRefundsAmount: number;
  reconciledManualAdjustmentsAmount: number;
  netCollectedRevenue: number;
  outstandingInvoicesAmount: number;
  overdueInvoicesAmount: number;
}

export interface FinanceFilterParams {
  currency?: string;
  fromDate?: string;
  toDate?: string;
  planCode?: string;
  category?: string;
  provider?: string;
  allowedBusinessIds?: string[] | null;
  includeInternalNotes?: boolean;
  granularity?: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'annual';
  page?: number;
  pageSize?: number;
}

function classifyLedgerRow(row: Record<string, unknown>): {
  executionMode: string;
  transactionClassification: string;
} {
  const entryType = String(row.entry_type || 'charge').toLowerCase();
  const status = String(row.status || '').toLowerCase();
  const planName = String(row.plan_name || '').toLowerCase();
  const notes = String(row.notes || '').toLowerCase();
  const provider = String(row.provider || '').toLowerCase();
  const reconStatus = String(row.reconciliation_status || 'unreconciled').toLowerCase();

  if (entryType === 'refund' || status === 'refunded') {
    const isManual =
      reconStatus === 'manual_reconciled' ||
      planName.includes('manual') ||
      notes.includes('manual accounting adjustment');
    const isGateway =
      !isManual &&
      (planName.includes('gateway') ||
        notes.includes('gateway') ||
        (provider === 'paystack' && reconStatus === 'matched'));
    if (isGateway) {
      return {
        executionMode: 'actual_gateway_refund',
        transactionClassification: 'Actual Gateway Refund',
      };
    }
    return {
      executionMode: 'manual_accounting_adjustment',
      transactionClassification: 'Completed Manual Accounting Adjustment',
    };
  }

  if (entryType === 'adjustment') {
    if (reconStatus === 'manual_reconciled') {
      return {
        executionMode: 'reconciled_manual_adjustment',
        transactionClassification: 'Reconciled Manual Adjustment',
      };
    }
    return {
      executionMode: 'manual_accounting_adjustment',
      transactionClassification: 'Manual Accounting Adjustment',
    };
  }

  return {
    executionMode: 'charge',
    transactionClassification: 'Subscription Charge',
  };
}

function classifyRefundRequestExport(st: string, executionMode: string): {
  exportExecutionMode: string;
  transactionClassification: string;
} {
  if (st === 'completed') {
    return executionMode === 'gateway'
      ? { exportExecutionMode: 'actual_gateway_refund', transactionClassification: 'Actual Gateway Refund' }
      : {
          exportExecutionMode: 'manual_accounting_adjustment',
          transactionClassification: 'Completed Manual Accounting Adjustment',
        };
  }
  if (st === 'processing') {
    return { exportExecutionMode: 'pending_gateway_refund', transactionClassification: 'Pending Gateway Refund' };
  }
  if (st === 'failed') {
    return { exportExecutionMode: 'failed_gateway_refund', transactionClassification: 'Failed Gateway Refund' };
  }
  if (st === 'rejected') {
    return { exportExecutionMode: 'rejected_refund_request', transactionClassification: 'Rejected Refund Request' };
  }
  if (st === 'approved') {
    return {
      exportExecutionMode: 'approved_refund_request',
      transactionClassification: 'Approved Refund (Awaiting Execution)',
    };
  }
  return {
    exportExecutionMode: 'pending_review_refund_request',
    transactionClassification: 'Requested Refund (Pending Review)',
  };
}

function isoBucketKey(isoDate: string, granularity: FinanceFilterParams['granularity']): string {
  const clean = String(isoDate || '').slice(0, 10);
  if (!clean || clean.length < 10) return 'unknown';
  if (granularity === 'daily') return clean;
  if (granularity === 'weekly') {
    const dt = new Date(`${clean}T00:00:00Z`);
    if (Number.isNaN(dt.getTime())) return clean.slice(0, 7);
    const day = dt.getUTCDay();
    const diff = day === 0 ? -6 : 1 - day;
    dt.setUTCDate(dt.getUTCDate() + diff);
    return `W-${dt.toISOString().slice(0, 10)}`;
  }
  if (granularity === 'quarterly') {
    const yr = clean.slice(0, 4);
    const m = Number(clean.slice(5, 7));
    const q = Math.floor((Math.max(1, m) - 1) / 3) + 1;
    return `${yr}-Q${q}`;
  }
  if (granularity === 'annual') return clean.slice(0, 4);
  return clean.slice(0, 7);
}

/**
 * Computes GNV Worldwide's SaaS financial intelligence from verified ledger and subscription records.
 * Strictly excludes individual hotel/restaurant customer collections and enforces explicit per-currency reporting.
 */
export async function getGnvFinancialIntelligence(db: DbClient, filters: FinanceFilterParams = {}) {
  const now = new Date();
  const nowIsoStr = now.toISOString();
  const monthPrefix = nowIsoStr.slice(0, 7);
  const yearPrefix = nowIsoStr.slice(0, 4);
  const in30DaysIso = new Date(now.getTime() + 30 * 86_400_000).toISOString();
  const granularity = filters.granularity || 'monthly';
  const normCurrency = filters.currency && filters.currency !== 'ALL' ? filters.currency.trim().toUpperCase() : null;
  const fromDate = filters.fromDate ? String(filters.fromDate).trim() : null;
  const toDateEnd = filters.toDate ? `${String(filters.toDate).trim()}T23:59:59.999Z` : null;
  const normPlan = filters.planCode && filters.planCode !== 'ALL' ? String(filters.planCode).trim() : null;
  const normCategory = filters.category && filters.category !== 'ALL' ? String(filters.category).trim() : null;
  const normProvider = filters.provider && filters.provider !== 'ALL' ? String(filters.provider).trim() : null;
  const allowedIds =
    filters.allowedBusinessIds && filters.allowedBusinessIds.length > 0
      ? Array.from(new Set(filters.allowedBusinessIds.filter(Boolean)))
      : null;

  const pushCommon = (
    where: string[],
    args: unknown[],
    cols: {
      businessId: string;
      currency?: string;
      date?: string;
      planId?: string;
      category?: string;
      provider?: string;
    }
  ) => {
    const bizF = buildSqlBusinessScopeFilter(cols.businessId, allowedIds);
    if (bizF.clause) {
      where.push(bizF.clause.replace(/^\s*AND\s+/, ''));
      args.push(...bizF.args);
    }
    if (normCurrency && cols.currency) {
      where.push(`UPPER(${cols.currency}) = ?`);
      args.push(normCurrency);
    }
    if (fromDate && cols.date) {
      where.push(`${cols.date} >= ?`);
      args.push(fromDate);
    }
    if (toDateEnd && cols.date) {
      where.push(`${cols.date} <= ?`);
      args.push(toDateEnd);
    }
    if (normPlan && cols.planId) {
      where.push(
        `(${cols.planId} = ? OR EXISTS (SELECT 1 FROM subscription_plans pl WHERE pl.id = ${cols.planId} AND pl.code = ?))`
      );
      args.push(normPlan, normPlan);
    }
    if (normCategory && cols.category) {
      where.push(`LOWER(${cols.category}) = LOWER(?)`);
      args.push(normCategory);
    }
    if (normProvider && cols.provider) {
      where.push(`${cols.provider} = ?`);
      args.push(normProvider);
    }
  };

  const wherePay: string[] = ['1 = 1'];
  const argsPay: unknown[] = [];
  pushCommon(wherePay, argsPay, {
    businessId: 'sp.business_id',
    currency: 'sp.currency',
    date: 'sp.created_at',
    planId: 'si.plan_id',
    category: 'b.category',
    provider: 'sp.provider',
  });

  const whereLedger: string[] = ['1 = 1'];
  const argsLedger: unknown[] = [];
  pushCommon(whereLedger, argsLedger, {
    businessId: 'l.business_id',
    currency: 'l.currency',
    date: 'l.created_at',
    planId: 'si.plan_id',
    category: 'b.category',
    provider: 'l.provider',
  });

  const whereSubs: string[] = ['1 = 1'];
  const argsSubs: unknown[] = [];
  pushCommon(whereSubs, argsSubs, {
    businessId: 's.business_id',
    currency: 's.currency',
    date: 's.created_at',
    planId: 's.plan_id',
    category: 'b.category',
  });
  if (normProvider) {
    whereSubs.push(
      `EXISTS (SELECT 1 FROM subscription_payments spx WHERE spx.subscription_id = s.id AND spx.provider = ?)`
    );
    argsSubs.push(normProvider);
  }

  const whereInv: string[] = ['1 = 1'];
  const argsInv: unknown[] = [];
  pushCommon(whereInv, argsInv, {
    businessId: 'si.business_id',
    currency: 'si.currency',
    date: 'si.created_at',
    planId: 'si.plan_id',
    category: 'b.category',
  });
  if (normProvider) {
    whereInv.push(
      `EXISTS (SELECT 1 FROM subscription_payments spx WHERE spx.invoice_id = si.id AND spx.provider = ?)`
    );
    argsInv.push(normProvider);
  }

  const whereRefundReq: string[] = ['1 = 1'];
  const argsRefundReq: unknown[] = [];
  pushCommon(whereRefundReq, argsRefundReq, {
    businessId: 'rr.business_id',
    currency: 'rr.currency',
    date: 'rr.created_at',
    planId: 'si.plan_id',
    category: 'b.category',
    provider: "COALESCE(NULLIF(rr.provider, ''), sp.provider)",
  });

  const whereRecon: string[] = ['1 = 1'];
  const argsRecon: unknown[] = [];
  pushCommon(whereRecon, argsRecon, {
    businessId: 'gr.business_id',
    currency: 'gr.currency',
    date: 'gr.created_at',
    planId: 'si.plan_id',
    category: 'b.category',
    provider: 'gr.provider',
  });

  const whereWebhook: string[] = [`w.scope = 'platform_subscription'`];
  const argsWebhook: unknown[] = [];
  pushCommon(whereWebhook, argsWebhook, {
    businessId: 'w.business_id',
    date: 'w.processed_at',
    category: 'b.category',
    provider: 'w.provider',
  });

  const [
    currencyTotalsRows,
    refundLedgerRows,
    legacyRefundNoLedgerRows,
    activeSubsRows,
    invoiceCountsRow,
    outstandingCurrencyRows,
    overdueCurrencyRows,
    subHealthRow,
    dailyTimeSeriesRows,
    byPlanRows,
    byCategoryRows,
    byProviderRows,
    byPeriodRows,
    byActionRows,
    ledgerEntriesRaw,
    refundRequestsRaw,
    refundReqStatusRows,
    reconciliationRecordsRaw,
    webhookStatsRows,
  ] = await Promise.all([
    // Collected revenue strictly from verified settled 'paid' subscription payments
    db
      .prepare(
        `SELECT UPPER(sp.currency) AS currency,
                COALESCE(SUM(CASE WHEN sp.status IN ('paid', 'refunded') THEN sp.amount ELSE 0 END), 0) AS gross_collected,
                COALESCE(SUM(CASE WHEN sp.status IN ('paid', 'refunded') AND SUBSTR(COALESCE(CAST(sp.verified_at AS TEXT), CAST(sp.created_at AS TEXT)), 1, 7) = ? THEN sp.amount ELSE 0 END), 0) AS collected_month,
                COALESCE(SUM(CASE WHEN sp.status IN ('paid', 'refunded') AND SUBSTR(COALESCE(CAST(sp.verified_at AS TEXT), CAST(sp.created_at AS TEXT)), 1, 4) = ? THEN sp.amount ELSE 0 END), 0) AS collected_year,
                SUM(CASE WHEN sp.status IN ('paid', 'refunded') THEN 1 ELSE 0 END) AS successful_attempts,
                SUM(CASE WHEN sp.status IN ('failed', 'rejected') THEN 1 ELSE 0 END) AS failed_attempts
         FROM subscription_payments sp
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         JOIN businesses b ON b.id = sp.business_id
         WHERE ${wherePay.join(' AND ')}
         GROUP BY UPPER(sp.currency)`
      )
      .all(monthPrefix, yearPrefix, ...argsPay) as Promise<Array<Record<string, unknown>>>,

    // Dedicated refund & adjustment entries recorded in platform_subscription_ledger (filtered identically!)
    db
      .prepare(
        `SELECT UPPER(l.currency) AS currency,
                COALESCE(SUM(CASE WHEN l.entry_type = 'refund' OR l.status = 'refunded' THEN ABS(l.amount) ELSE 0 END), 0) AS refunded_total,
                COALESCE(SUM(CASE WHEN (l.entry_type = 'refund' OR l.status = 'refunded') AND NOT (
                  COALESCE(l.reconciliation_status, '') = 'manual_reconciled'
                  OR LOWER(COALESCE(l.plan_name, '')) LIKE '%manual%'
                  OR LOWER(COALESCE(l.notes, '')) LIKE '%manual accounting adjustment%'
                ) AND (
                  LOWER(COALESCE(l.plan_name, '')) LIKE '%gateway%'
                  OR LOWER(COALESCE(l.notes, '')) LIKE '%gateway%'
                  OR (LOWER(COALESCE(l.provider, '')) = 'paystack' AND COALESCE(l.reconciliation_status, '') = 'matched')
                ) THEN ABS(l.amount) ELSE 0 END), 0) AS gateway_refunds_completed,
                COALESCE(SUM(CASE WHEN (l.entry_type = 'refund' OR l.status = 'refunded') AND (
                  COALESCE(l.reconciliation_status, '') = 'manual_reconciled'
                  OR LOWER(COALESCE(l.plan_name, '')) LIKE '%manual%'
                  OR LOWER(COALESCE(l.notes, '')) LIKE '%manual accounting adjustment%'
                  OR NOT (
                    LOWER(COALESCE(l.plan_name, '')) LIKE '%gateway%'
                    OR LOWER(COALESCE(l.notes, '')) LIKE '%gateway%'
                    OR (LOWER(COALESCE(l.provider, '')) = 'paystack' AND COALESCE(l.reconciliation_status, '') = 'matched')
                  )
                ) THEN ABS(l.amount) ELSE 0 END), 0) AS manual_adjustments_completed,
                COALESCE(SUM(CASE WHEN l.entry_type = 'adjustment' THEN ABS(l.amount) ELSE 0 END), 0) AS reconciled_manual_adjustments,
                COUNT(*) AS refund_count
         FROM platform_subscription_ledger l
         JOIN businesses b ON b.id = l.business_id
         LEFT JOIN subscription_invoices si ON si.id = l.invoice_id
         WHERE (l.entry_type IN ('refund', 'adjustment') OR l.status = 'refunded') AND ${whereLedger.join(' AND ')}
         GROUP BY UPPER(l.currency)`
      )
      .all(...argsLedger) as Promise<Array<Record<string, unknown>>>,

    // Legacy refunded payments lacking a dedicated refund ledger entry (avoiding double count)
    db
      .prepare(
        `SELECT UPPER(sp.currency) AS currency,
                COALESCE(SUM(sp.amount), 0) AS legacy_refunded
         FROM subscription_payments sp
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         JOIN businesses b ON b.id = sp.business_id
         WHERE sp.status = 'refunded'
           AND NOT EXISTS (
             SELECT 1 FROM platform_subscription_ledger l2
             WHERE l2.payment_id = sp.id AND l2.entry_type = 'refund'
           )
           AND ${wherePay.join(' AND ')}
         GROUP BY UPPER(sp.currency)`
      )
      .all(...argsPay) as Promise<Array<Record<string, unknown>>>,

    // ARR/MRR from active paid non-trial subscriptions grouped by currency (filtered!)
    db
      .prepare(
        `SELECT UPPER(s.currency) AS currency,
                s.billing_interval,
                s.annual_price
         FROM subscriptions s
         JOIN businesses b ON b.id = s.business_id
         WHERE s.status IN ('active', 'expiring_soon')
           AND COALESCE(s.is_trial, 0) = 0
           AND ${whereSubs.join(' AND ')}`
      )
      .all(...argsSubs) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT
           SUM(CASE WHEN si.status IN ('unpaid', 'pending_verification') THEN 1 ELSE 0 END) AS outstanding_count,
           SUM(CASE WHEN si.status = 'unpaid' AND si.due_date < ? THEN 1 ELSE 0 END) AS overdue_count
         FROM subscription_invoices si
         JOIN businesses b ON b.id = si.business_id
         WHERE ${whereInv.join(' AND ')}`
      )
      .get(nowIsoStr, ...argsInv) as Promise<Record<string, unknown> | undefined>,

    db
      .prepare(
        `SELECT UPPER(si.currency) AS currency, COALESCE(SUM(si.total_amount), 0) AS amt
         FROM subscription_invoices si
         JOIN businesses b ON b.id = si.business_id
         WHERE si.status IN ('unpaid', 'pending_verification') AND ${whereInv.join(' AND ')}
         GROUP BY UPPER(si.currency)`
      )
      .all(...argsInv) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT UPPER(si.currency) AS currency, COALESCE(SUM(si.total_amount), 0) AS amt
         FROM subscription_invoices si
         JOIN businesses b ON b.id = si.business_id
         WHERE si.status = 'unpaid' AND si.due_date < ? AND ${whereInv.join(' AND ')}
         GROUP BY UPPER(si.currency)`
      )
      .all(nowIsoStr, ...argsInv) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT
           COUNT(DISTINCT CASE WHEN s.status IN ('active', 'expiring_soon') AND COALESCE(s.is_trial, 0) = 0 THEN s.business_id END) AS active_paying_businesses,
           COUNT(DISTINCT CASE WHEN s.status IN ('active', 'expiring_soon') AND COALESCE(s.is_trial, 0) = 1 THEN s.business_id END) AS trial_businesses,
           COUNT(DISTINCT CASE WHEN s.status = 'expired' THEN s.business_id END) AS expired_subscriptions,
           COUNT(DISTINCT CASE WHEN s.status IN ('active', 'expiring_soon', 'grace_period') AND s.expires_at IS NOT NULL AND s.expires_at <= ? THEN s.business_id END) AS renewals_due,
           COUNT(DISTINCT CASE WHEN s.status = 'cancelled' THEN s.business_id END) AS cancelled_subscriptions
         FROM subscriptions s
         JOIN businesses b ON b.id = s.business_id
         WHERE ${whereSubs.join(' AND ')}`
      )
      .get(in30DaysIso, ...argsSubs) as Promise<Record<string, unknown> | undefined>,

    // Scalable SQL daily GROUP BY (zero LIMIT 500 truncation!)
    db
      .prepare(
        `SELECT SUBSTR(COALESCE(CAST(sp.verified_at AS TEXT), CAST(sp.created_at AS TEXT)), 1, 10) AS day_key,
                UPPER(sp.currency) AS currency,
                COALESCE(SUM(sp.amount), 0) AS amount,
                COUNT(*) AS tx_count
         FROM subscription_payments sp
         JOIN businesses b ON b.id = sp.business_id
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE sp.status = 'paid' AND ${wherePay.join(' AND ')}
         GROUP BY SUBSTR(COALESCE(CAST(sp.verified_at AS TEXT), CAST(sp.created_at AS TEXT)), 1, 10), UPPER(sp.currency)
         ORDER BY day_key ASC`
      )
      .all(...argsPay) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT COALESCE(si.plan_name, 'Unknown') AS label, UPPER(sp.currency) AS currency,
                COALESCE(SUM(sp.amount), 0) AS amount, COUNT(*) AS tx_count
         FROM subscription_payments sp
         JOIN businesses b ON b.id = sp.business_id
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE sp.status = 'paid' AND ${wherePay.join(' AND ')}
         GROUP BY COALESCE(si.plan_name, 'Unknown'), UPPER(sp.currency)`
      )
      .all(...argsPay) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT COALESCE(b.category, 'Other') AS label, UPPER(sp.currency) AS currency,
                COALESCE(SUM(sp.amount), 0) AS amount, COUNT(*) AS tx_count
         FROM subscription_payments sp
         JOIN businesses b ON b.id = sp.business_id
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE sp.status = 'paid' AND ${wherePay.join(' AND ')}
         GROUP BY COALESCE(b.category, 'Other'), UPPER(sp.currency)`
      )
      .all(...argsPay) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT COALESCE(sp.provider, 'unknown') AS label, UPPER(sp.currency) AS currency,
                COALESCE(SUM(sp.amount), 0) AS amount, COUNT(*) AS tx_count
         FROM subscription_payments sp
         JOIN businesses b ON b.id = sp.business_id
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE sp.status = 'paid' AND ${wherePay.join(' AND ')}
         GROUP BY COALESCE(sp.provider, 'unknown'), UPPER(sp.currency)`
      )
      .all(...argsPay) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT COALESCE(sub.billing_interval, 'annual') AS label, UPPER(sp.currency) AS currency,
                COALESCE(SUM(sp.amount), 0) AS amount, COUNT(*) AS tx_count
         FROM subscription_payments sp
         JOIN businesses b ON b.id = sp.business_id
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         LEFT JOIN subscriptions sub ON sub.id = sp.subscription_id
         WHERE sp.status = 'paid' AND ${wherePay.join(' AND ')}
         GROUP BY COALESCE(sub.billing_interval, 'annual'), UPPER(sp.currency)`
      )
      .all(...argsPay) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT CASE WHEN COALESCE(si.billing_action, 'initial') = 'renewal' THEN 'Renewal' ELSE 'New Subscription / Upgrade' END AS label,
                UPPER(sp.currency) AS currency,
                COALESCE(SUM(sp.amount), 0) AS amount, COUNT(*) AS tx_count
         FROM subscription_payments sp
         JOIN businesses b ON b.id = sp.business_id
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE sp.status = 'paid' AND ${wherePay.join(' AND ')}
         GROUP BY CASE WHEN COALESCE(si.billing_action, 'initial') = 'renewal' THEN 'Renewal' ELSE 'New Subscription / Upgrade' END, UPPER(sp.currency)`
      )
      .all(...argsPay) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT l.*, b.name AS business_name, b.category AS business_category
         FROM platform_subscription_ledger l
         JOIN businesses b ON b.id = l.business_id
         LEFT JOIN subscription_invoices si ON si.id = l.invoice_id
         WHERE ${whereLedger.join(' AND ')}
         ORDER BY l.created_at DESC
         LIMIT 300`
      )
      .all(...argsLedger) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT rr.*, b.name AS business_name, sp.payment_ref, si.invoice_number
         FROM subscription_refund_requests rr
         JOIN businesses b ON b.id = rr.business_id
         JOIN subscription_payments sp ON sp.id = rr.payment_id
         JOIN subscription_invoices si ON si.id = rr.invoice_id
         WHERE ${whereRefundReq.join(' AND ')}
         ORDER BY rr.created_at DESC
         LIMIT 100`
      )
      .all(...argsRefundReq) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT UPPER(rr.currency) AS currency, rr.status, COALESCE(SUM(rr.refund_amount), 0) AS amt
         FROM subscription_refund_requests rr
         JOIN businesses b ON b.id = rr.business_id
         JOIN subscription_payments sp ON sp.id = rr.payment_id
         JOIN subscription_invoices si ON si.id = rr.invoice_id
         WHERE rr.status IN ('processing', 'failed') AND ${whereRefundReq.join(' AND ')}
         GROUP BY UPPER(rr.currency), rr.status`
      )
      .all(...argsRefundReq) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT gr.*, b.name AS business_name
         FROM gnv_reconciliation_records gr
         LEFT JOIN businesses b ON b.id = gr.business_id
         LEFT JOIN subscription_invoices si ON si.id = gr.invoice_id
         WHERE ${whereRecon.join(' AND ')}
         ORDER BY CASE WHEN gr.status = 'open' THEN 0 ELSE 1 END, gr.created_at DESC
         LIMIT 150`
      )
      .all(...argsRecon) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT w.status, COUNT(*) AS cnt, COALESCE(SUM(w.retry_count), 0) AS retries
         FROM payment_webhook_events w
         LEFT JOIN businesses b ON b.id = w.business_id
         WHERE ${whereWebhook.join(' AND ')}
         GROUP BY w.status`
      )
      .all(...argsWebhook) as Promise<Array<Record<string, unknown>>>,
  ]);

  const currencyMap = new Map<string, CurrencyRevenueSummary>();
  const ensureCurr = (curr: string): CurrencyRevenueSummary => {
    const key = (curr || 'NGN').toUpperCase();
    const existing = currencyMap.get(key);
    if (existing) return existing;
    const blank: CurrencyRevenueSummary = {
      currency: key,
      totalRevenueCollected: 0,
      revenueThisMonth: 0,
      revenueThisYear: 0,
      arr: 0,
      mrr: 0,
      refundsTotal: 0,
      gatewayRefundsCompleted: 0,
      manualAdjustmentsCompleted: 0,
      pendingGatewayRefundsAmount: 0,
      failedGatewayRefundsAmount: 0,
      reconciledManualAdjustmentsAmount: 0,
      netCollectedRevenue: 0,
      outstandingInvoicesAmount: 0,
      overdueInvoicesAmount: 0,
    };
    currencyMap.set(key, blank);
    return blank;
  };

  let successfulPaymentAttempts = 0;
  let failedPaymentAttempts = 0;

  for (const row of currencyTotalsRows) {
    const c = ensureCurr(String(row.currency || 'NGN'));
    c.totalRevenueCollected = Number(row.gross_collected || 0);
    c.revenueThisMonth = Number(row.collected_month || 0);
    c.revenueThisYear = Number(row.collected_year || 0);
    successfulPaymentAttempts += Number(row.successful_attempts || 0);
    failedPaymentAttempts += Number(row.failed_attempts || 0);
  }

  for (const row of refundLedgerRows) {
    const c = ensureCurr(String(row.currency || 'NGN'));
    c.refundsTotal += Number(row.refunded_total || 0);
    c.gatewayRefundsCompleted += Number(row.gateway_refunds_completed || 0);
    c.manualAdjustmentsCompleted += Number(row.manual_adjustments_completed || 0);
    c.reconciledManualAdjustmentsAmount += Number(row.reconciled_manual_adjustments || 0);
  }

  for (const row of legacyRefundNoLedgerRows) {
    const c = ensureCurr(String(row.currency || 'NGN'));
    const legacyAmt = Number(row.legacy_refunded || 0);
    c.refundsTotal += legacyAmt;
    c.manualAdjustmentsCompleted += legacyAmt;
  }

  for (const row of refundReqStatusRows) {
    const c = ensureCurr(String(row.currency || 'NGN'));
    const st = String(row.status || '');
    if (st === 'processing') {
      c.pendingGatewayRefundsAmount += Number(row.amt || 0);
    } else if (st === 'failed') {
      c.failedGatewayRefundsAmount += Number(row.amt || 0);
    }
  }

  for (const sub of activeSubsRows) {
    const c = ensureCurr(String(sub.currency || 'NGN'));
    const amt = Number(sub.annual_price || 0);
    const interval = String(sub.billing_interval || 'annual');
    const annualized =
      interval === 'monthly' ? amt * 12 : interval === 'quarterly' ? amt * 4 : amt;
    c.arr += annualized;
  }

  for (const row of outstandingCurrencyRows) {
    ensureCurr(String(row.currency || 'NGN')).outstandingInvoicesAmount = Number(row.amt || 0);
  }
  for (const row of overdueCurrencyRows) {
    ensureCurr(String(row.currency || 'NGN')).overdueInvoicesAmount = Number(row.amt || 0);
  }

  for (const summary of currencyMap.values()) {
    summary.mrr = Math.round((summary.arr / 12) * 100) / 100;
    summary.netCollectedRevenue = Math.max(0, Math.round((summary.totalRevenueCollected - summary.refundsTotal) * 100) / 100);
  }

  if (currencyMap.size === 0) {
    ensureCurr(normCurrency || 'NGN');
  }

  // Scalable time-series roll-up across ALL matched rows from daily SQL aggregates
  const timeSeriesMap = new Map<string, { bucket: string; currency: string; amount: number; count: number }>();
  for (const r of dailyTimeSeriesRows) {
    const bucket = isoBucketKey(String(r.day_key || ''), granularity);
    const curr = String(r.currency || 'NGN').toUpperCase();
    const k = `${bucket}::${curr}`;
    const prev = timeSeriesMap.get(k) || { bucket, currency: curr, amount: 0, count: 0 };
    prev.amount += Number(r.amount || 0);
    prev.count += Number(r.tx_count || 0);
    timeSeriesMap.set(k, prev);
  }

  const mapSqlSeg = (rows: Array<Record<string, unknown>>) =>
    rows.map((r) => ({
      label: String(r.label || 'Unknown'),
      currency: String(r.currency || 'NGN').toUpperCase(),
      amount: Number(r.amount || 0),
      count: Number(r.tx_count || 0),
    }));

  const includeInternalNotes = Boolean(filters.includeInternalNotes);

  const ledgerEntries = ledgerEntriesRaw.map((row) => {
    const classified = classifyLedgerRow(row);
    const rawNotes = row.notes ? String(row.notes) : '';
    return {
      ...row,
      notes: includeInternalNotes ? row.notes : rawNotes ? '[Restricted]' : null,
      executionMode: classified.executionMode,
      transactionClassification: classified.transactionClassification,
    };
  });

  const reconciliationRecords = reconciliationRecordsRaw.map((gr) => {
    const rawResNotes = gr.resolution_notes ? String(gr.resolution_notes) : '';
    return {
      ...gr,
      resolution_notes: includeInternalNotes ? gr.resolution_notes : rawResNotes ? '[Restricted]' : null,
    };
  });

  const refundRequests = refundRequestsRaw.map((rr) => {
    let meta: Record<string, unknown> = {};
    if (typeof rr.provider_response_json === 'string' && rr.provider_response_json.trim()) {
      try {
        meta = JSON.parse(rr.provider_response_json) as Record<string, unknown>;
      } catch {
        meta = {};
      }
    }
    const executionMode = String(
      meta.executionMode || (String(rr.provider || '').toLowerCase() === 'paystack' ? 'gateway' : 'manual_accounting_adjustment')
    );
    const st = String(rr.status || 'pending_review');
    const lifecycleLabel =
      st === 'pending_review'
        ? 'Requested'
        : st === 'approved'
        ? 'Approved'
        : st === 'processing'
        ? 'Submitted (Pending Gateway)'
        : st === 'completed'
        ? executionMode === 'manual_accounting_adjustment'
          ? 'Completed (Manual Adjustment)'
          : 'Successful'
        : st === 'failed'
        ? 'Failed'
        : 'Rejected';
    const exportClass = classifyRefundRequestExport(st, executionMode);
    const rawReasonNotes = rr.reason ? String(rr.reason) : '';
    return {
      ...rr,
      reason: includeInternalNotes ? rr.reason : rawReasonNotes ? '[Restricted]' : '',
      executionMode,
      exportExecutionMode: exportClass.exportExecutionMode,
      transactionClassification: exportClass.transactionClassification,
      gatewayExecuted: Boolean(meta.gatewayExecuted),
      lifecycleLabel,
    };
  });

  return {
    accountingPolicy: {
      timezone: 'UTC',
      collectedStatuses: ['paid'],
      excludedFromCollectedRevenue: ['initiated', 'pending_verification', 'failed', 'rejected'],
      refundsRecordedSeparately: true,
      currencyIsolationEnforced: true,
    },
    currencies: Array.from(currencyMap.values()),
    subscriptionMetrics: {
      activePayingBusinesses: Number(subHealthRow?.active_paying_businesses || 0),
      trialBusinesses: Number(subHealthRow?.trial_businesses || 0),
      expiredSubscriptions: Number(subHealthRow?.expired_subscriptions || 0),
      renewalsDue30d: Number(subHealthRow?.renewals_due || 0),
      cancelledSubscriptions: Number(subHealthRow?.cancelled_subscriptions || 0),
      outstandingInvoicesCount: Number(invoiceCountsRow?.outstanding_count || 0),
      overdueInvoicesCount: Number(invoiceCountsRow?.overdue_count || 0),
      successfulPaymentAttempts,
      failedPaymentAttempts,
    },
    timeSeries: Array.from(timeSeriesMap.values()).sort((a, b) => a.bucket.localeCompare(b.bucket)),
    segmentation: {
      byPlan: mapSqlSeg(byPlanRows),
      byCategory: mapSqlSeg(byCategoryRows),
      byPaymentMethod: mapSqlSeg(byProviderRows),
      byBillingPeriod: mapSqlSeg(byPeriodRows),
      byNewVsRenewal: mapSqlSeg(byActionRows),
    },
    ledgerEntries,
    refundRequests,
    reconciliationRecords,
    webhookStats: webhookStatsRows,
  };
}

export async function runGnvPaymentReconciliation(
  db: DbClient,
  params: { actorUserId: string; actorName: string; allowedBusinessIds?: string[] | null }
) {
  const now = nowIso();
  const fSp = buildSqlBusinessScopeFilter('sp.business_id', params.allowedBusinessIds);
  const fLed = buildSqlBusinessScopeFilter('business_id', params.allowedBusinessIds);
  const fWhk = buildSqlBusinessScopeFilter('business_id', params.allowedBusinessIds);
  const [paidPayments, ledgerCharges, webhookEvents] = await Promise.all([
    db
      .prepare(
        `SELECT sp.id, sp.payment_ref, sp.invoice_id, sp.business_id, sp.provider, sp.amount, sp.currency, sp.status, sp.provider_ref
         FROM subscription_payments sp
         WHERE 1 = 1 ${fSp.clause}`
      )
      .all(...fSp.args) as Promise<Array<Record<string, unknown>>>,
    db
      .prepare(
        `SELECT id, invoice_ref, business_id, payment_id, payment_ref, amount, currency, status, entry_type
         FROM platform_subscription_ledger
         WHERE entry_type = 'charge' ${fLed.clause}`
      )
      .all(...fLed.args) as Promise<Array<Record<string, unknown>>>,
    db
      .prepare(
        `SELECT id, provider, event_key, business_id, status, retry_count, payload_json
         FROM payment_webhook_events
         WHERE scope = 'platform_subscription' ${fWhk.clause}`
      )
      .all(...fWhk.args) as Promise<Array<Record<string, unknown>>>,
  ]);

  const ledgerByPaymentRef = new Map<string, Record<string, unknown>>();
  for (const l of ledgerCharges) {
    if (l.payment_ref) ledgerByPaymentRef.set(String(l.payment_ref), l);
  }

  let matchedCount = 0;
  let discrepancyCount = 0;

  for (const p of paidPayments) {
    const pRef = String(p.payment_ref || '');
    const pStatus = String(p.status || '');
    if (pStatus !== 'paid') continue;

    const ledgerRow = ledgerByPaymentRef.get(pRef);
    let discrepancyType: string | null = null;
    let confirmedAmt = Number(ledgerRow?.amount || 0);

    if (!ledgerRow) {
      discrepancyType = 'missing_internal';
      confirmedAmt = 0;
    } else if (Math.abs(Number(ledgerRow.amount) - Number(p.amount)) > 0.01) {
      discrepancyType = 'amount_mismatch';
    } else if (String(ledgerRow.currency).toUpperCase() !== String(p.currency).toUpperCase()) {
      discrepancyType = 'status_mismatch';
    }

    if (!discrepancyType) {
      matchedCount += 1;
      await db
        .prepare(
          `UPDATE platform_subscription_ledger
           SET reconciliation_status = 'matched', reconciled_at = ?, reconciled_by_user_id = ?
           WHERE payment_ref = ? AND reconciliation_status = 'unreconciled'`
        )
        .run(now, params.actorUserId, pRef);
      continue;
    }

    discrepancyCount += 1;
    const existingOpen = await db
      .prepare(
        `SELECT id FROM gnv_reconciliation_records
         WHERE payment_id = ? AND discrepancy_type = ? AND status = 'open' LIMIT 1`
      )
      .get(String(p.id), discrepancyType);
    if (!existingOpen) {
      await db
        .prepare(
          `INSERT INTO gnv_reconciliation_records
           (id, reconciliation_ref, scope, business_id, invoice_id, payment_id, provider, provider_ref,
            expected_amount, confirmed_amount, currency, discrepancy_type, status, reconciled_by_user_id, reconciled_by_name, created_at)
           VALUES (?, ?, 'platform_subscription', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`
        )
        .run(
          newId('rec'),
          generateRef('GNV-REC'),
          String(p.business_id),
          String(p.invoice_id),
          String(p.id),
          String(p.provider || ''),
          String(p.provider_ref || pRef),
          Number(p.amount || 0),
          confirmedAmt,
          String(p.currency || 'NGN').toUpperCase(),
          discrepancyType,
          params.actorUserId,
          params.actorName,
          now
        );
    }
  }

  for (const w of webhookEvents) {
    if (Number(w.retry_count || 0) > 0) {
      const existingDup = await db
        .prepare(
          `SELECT id FROM gnv_reconciliation_records
           WHERE webhook_event_id = ? AND discrepancy_type = 'duplicate_webhook' LIMIT 1`
        )
        .get(String(w.id));
      if (!existingDup) {
        discrepancyCount += 1;
        await db
          .prepare(
            `INSERT INTO gnv_reconciliation_records
             (id, reconciliation_ref, scope, business_id, webhook_event_id, provider, provider_ref,
              expected_amount, confirmed_amount, currency, discrepancy_type, status, resolution_notes, reconciled_by_user_id, reconciled_by_name, created_at, resolved_at)
             VALUES (?, ?, 'platform_subscription', ?, ?, ?, ?, 0, 0, 'NGN', 'duplicate_webhook', 'resolved', 'Duplicate webhook automatically deduplicated without double-crediting.', ?, ?, ?, ?)`
          )
          .run(
            newId('rec'),
            generateRef('GNV-REC'),
            w.business_id ? String(w.business_id) : null,
            String(w.id),
            String(w.provider || ''),
            String(w.event_key || ''),
            params.actorUserId,
            params.actorName,
            now,
            now
          );
      }
    }
  }

  await recordAuditLog(db, {
    businessId: null,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'gnv_financial_reconciliation_run',
    entityType: 'gnv_reconciliation',
    entityId: 'gnv_reconciliation',
    newValue: { matchedCount, discrepancyCount },
  });

  return { ok: true, matchedCount, discrepancyCount };
}

export async function resolveReconciliationDiscrepancy(
  db: DbClient,
  params: {
    reconciliationId: string;
    decision: 'resolved' | 'ignored';
    notes: string;
    createAdjustmentEntry?: boolean;
    actorUserId: string;
    actorName: string;
  }
) {
  const notes = params.notes.trim();
  if (notes.length < 5) {
    throw new DomainError('Mandatory reconciliation justification (min 5 chars) is required.', 400, 'REASON_REQUIRED');
  }
  const rec = (await db
    .prepare(`SELECT * FROM gnv_reconciliation_records WHERE id = ?`)
    .get(params.reconciliationId)) as Record<string, unknown> | undefined;
  if (!rec) throw new DomainError('Reconciliation record not found.', 404);

  const now = nowIso();
  await db
    .prepare(
      `UPDATE gnv_reconciliation_records
       SET status = ?, resolution_notes = ?, reconciled_by_user_id = ?, reconciled_by_name = ?, resolved_at = ?
       WHERE id = ?`
    )
    .run(params.decision, notes, params.actorUserId, params.actorName, now, params.reconciliationId);

  if (params.createAdjustmentEntry && params.decision === 'resolved' && rec.business_id) {
    const diff = Number(rec.expected_amount || 0) - Number(rec.confirmed_amount || 0);
    await db
      .prepare(
        `INSERT INTO platform_subscription_ledger
         (id, invoice_ref, business_id, invoice_id, payment_id, plan_name, billing_period, entry_type,
          amount, currency, status, provider, payment_ref, reconciliation_status, reconciled_at, reconciled_by_user_id, notes, created_at)
         VALUES (?, ?, ?, ?, ?, 'Manual Reconciliation Adjustment', 'annual', 'adjustment', ?, ?, 'paid', ?, ?, 'manual_reconciled', ?, ?, ?, ?)`
      )
      .run(
        newId('psl'),
        generateRef('GNV-ADJ'),
        String(rec.business_id),
        rec.invoice_id ? String(rec.invoice_id) : null,
        rec.payment_id ? String(rec.payment_id) : null,
        diff,
        String(rec.currency || 'NGN'),
        String(rec.provider || 'manual_comp'),
        String(rec.provider_ref || ''),
        now,
        params.actorUserId,
        notes,
        now
      );
  }

  await recordAuditLog(db, {
    businessId: rec.business_id ? String(rec.business_id) : null,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'gnv_reconciliation_resolved',
    entityType: 'gnv_reconciliation_record',
    entityId: params.reconciliationId,
    newValue: { decision: params.decision, notes, createdAdjustment: Boolean(params.createAdjustmentEntry) },
  });

  return { ok: true, reconciliationId: params.reconciliationId, status: params.decision };
}

export async function createOrExecuteSubscriptionRefund(
  db: DbClient,
  params: {
    paymentId: string;
    refundAmount?: number;
    reason: string;
    revokeLicence?: boolean;
    executeImmediately?: boolean;
    executionMode?: 'gateway' | 'manual_adjustment';
    confirmSandbox?: boolean;
    actorUserId: string;
    actorName: string;
  }
) {
  const reason = params.reason.trim();
  if (reason.length < 5) {
    throw new DomainError('A clear refund reason (min 5 characters) is required.', 400, 'REASON_REQUIRED');
  }

  const pay = (await db
    .prepare(`SELECT * FROM subscription_payments WHERE id = ?`)
    .get(params.paymentId)) as Record<string, unknown> | undefined;
  if (!pay) throw new DomainError('Subscription payment not found.', 404);
  if (String(pay.status) === 'refunded') {
    throw new DomainError('This payment has already been refunded.', 400, 'ALREADY_REFUNDED');
  }
  if (String(pay.status) !== 'paid') {
    throw new DomainError('Only settled paid subscription transactions can be refunded.', 400, 'INVALID_PAYMENT_STATUS');
  }

  const priorRow = (await db
    .prepare(
      `SELECT COALESCE(SUM(refund_amount), 0) AS already_refunded
       FROM subscription_refund_requests
       WHERE payment_id = ? AND status IN ('pending_review', 'approved', 'processing', 'completed')`
    )
    .get(params.paymentId)) as { already_refunded?: number } | undefined;
  const originalAmount = Number(pay.amount || 0);
  const alreadyRefunded = Number(priorRow?.already_refunded || 0);
  const requestedAmount =
    params.refundAmount !== undefined ? Number(params.refundAmount) : originalAmount - alreadyRefunded;

  if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
    throw new DomainError('Refund amount must be greater than zero.', 400, 'INVALID_REFUND_AMOUNT');
  }
  if (requestedAmount > originalAmount - alreadyRefunded + 0.01) {
    throw new DomainError(
      `Refund amount (${requestedAmount}) exceeds remaining refundable balance (${Math.max(0, originalAmount - alreadyRefunded)}).`,
      400,
      'REFUND_EXCEEDS_PAYMENT'
    );
  }

  const now = nowIso();
  const refundId = newId('srf');
  const refundRef = generateRef('GNV-RFD');
  const revokeLicence = params.revokeLicence !== false;
  const provider = String(pay.provider || '').toLowerCase();

  if (params.executionMode === 'gateway' && provider !== 'paystack') {
    throw new DomainError(
      `Automated gateway refund is only available for Paystack payments (payment provider is ${provider || 'manual'}). Use Manual Accounting Adjustment instead.`,
      400,
      'UNSUPPORTED_GATEWAY_REFUND'
    );
  }

  await db
    .prepare(
      `INSERT INTO subscription_refund_requests
       (id, refund_ref, business_id, subscription_id, invoice_id, payment_id, requested_by_user_id, requested_by_name,
        reviewed_by_user_id, reviewed_by_name, refund_amount, currency, reason, provider, status, revoke_licence, provider_response_json, created_at, reviewed_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', ?, ?, ?, ?, NULL)`
    )
    .run(
      refundId,
      refundRef,
      String(pay.business_id),
      pay.subscription_id ? String(pay.subscription_id) : null,
      String(pay.invoice_id),
      params.paymentId,
      params.actorUserId,
      params.actorName,
      params.executeImmediately ? params.actorUserId : null,
      params.executeImmediately ? params.actorName : '',
      requestedAmount,
      String(pay.currency || 'NGN'),
      reason,
      provider,
      revokeLicence ? 1 : 0,
      JSON.stringify({
        requestedExecutionMode: params.executionMode || null,
        defaultModeHint: provider === 'paystack' ? 'gateway' : 'manual_accounting_adjustment',
        gatewayExecuted: false,
      }),
      now,
      params.executeImmediately ? now : null
    );

  if (params.executeImmediately) {
    return executeApprovedSubscriptionRefund(db, {
      refundRow: {
        id: refundId,
        refund_ref: refundRef,
        business_id: String(pay.business_id),
        subscription_id: pay.subscription_id ? String(pay.subscription_id) : null,
        invoice_id: String(pay.invoice_id),
        payment_id: params.paymentId,
        refund_amount: requestedAmount,
        currency: String(pay.currency || 'NGN'),
        reason,
        revoke_licence: revokeLicence ? 1 : 0,
      },
      payment: pay,
      executionMode: params.executionMode,
      confirmSandbox: params.confirmSandbox,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      now,
    });
  }

  await recordAuditLog(db, {
    businessId: String(pay.business_id),
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'subscription_refund_requested',
    entityType: 'subscription_refund_request',
    entityId: refundId,
    newValue: {
      refundRef,
      paymentId: params.paymentId,
      refundAmount: requestedAmount,
      requestedExecutionMode: params.executionMode || null,
      reason,
    },
  });

  return { ok: true, refundId, refundRef, status: 'pending_review', refundAmount: requestedAmount };
}

async function buildPlatformPaystackConfig(db: DbClient): Promise<{
  config: GatewayConfigRow;
  secretKey: string;
}> {
  const creds = await resolvePlatformGatewayCredentials(db, 'paystack');
  return {
    secretKey: creds.secretKey,
    config: {
      id: 'gnv-platform-paystack',
      business_id: '__gnv_platform__',
      provider: 'paystack',
      public_key: creds.publicKey,
      secret_key_encrypted: creds.secretKey ? encryptSecret(creds.secretKey) : '',
      encryption_key_encrypted: '',
      webhook_secret_encrypted: '',
      is_enabled: 1,
      mode: creds.mode === 'live' ? 'live' : 'test',
      connection_status: 'verified',
      merchant_name: 'GNV Hospitality OS Platform',
      merchant_email: '',
      merchant_id: '',
      supports_virtual_accounts: 0,
    },
  };
}

async function executeApprovedSubscriptionRefund(
  db: DbClient,
  params: {
    refundRow: Record<string, unknown>;
    payment: Record<string, unknown>;
    executionMode?: 'gateway' | 'manual_adjustment';
    confirmSandbox?: boolean;
    actorUserId: string;
    actorName: string;
    now: string;
  }
) {
  const refundId = String(params.refundRow.id);
  const refundRef = String(params.refundRow.refund_ref);
  const businessId = String(params.payment.business_id);
  const provider = String(params.payment.provider || '').toLowerCase();
  const refundAmount = Number(params.refundRow.refund_amount || 0);
  const reason = String(params.refundRow.reason || '');
  const revokeLicence = Number(params.refundRow.revoke_licence ?? 1) === 1;

  if (params.executionMode === 'gateway' && provider !== 'paystack') {
    throw new DomainError(
      `Automated gateway refund is only supported for Paystack transactions (provider is ${provider || 'manual'}).`,
      400,
      'UNSUPPORTED_GATEWAY_REFUND'
    );
  }

  let requestedMode = params.executionMode;
  if (!requestedMode && typeof params.refundRow.provider_response_json === 'string' && params.refundRow.provider_response_json) {
    try {
      const prevMeta = JSON.parse(params.refundRow.provider_response_json) as Record<string, unknown>;
      if (prevMeta.requestedExecutionMode === 'manual_accounting_adjustment' || prevMeta.requestedExecutionMode === 'manual_adjustment') {
        requestedMode = 'manual_adjustment';
      } else if (prevMeta.requestedExecutionMode === 'gateway') {
        requestedMode = 'gateway';
      }
    } catch {
      // ignore invalid metadata
    }
  }

  if (provider === 'paystack' && requestedMode !== 'manual_adjustment') {
    const { config, secretKey } = await buildPlatformPaystackConfig(db);
    const canExecRemote = canExecuteRemoteGatewayApi(secretKey);
    const sandboxRequested = process.env.NODE_ENV !== 'production' && Boolean(params.confirmSandbox);

    if (canExecRemote || sandboxRequested || requestedMode === 'gateway') {
      if (!canExecRemote && !sandboxRequested) {
        if (process.env.NODE_ENV === 'production') {
          await db
            .prepare(
              `UPDATE subscription_refund_requests
               SET status = 'failed', reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ?, provider_response_json = ?
               WHERE id = ?`
            )
            .run(
              params.actorUserId,
              params.actorName,
              params.now,
              JSON.stringify({
                executionMode: 'gateway',
                gatewayExecuted: false,
                error: 'GNV Paystack secret key is not configured for automated gateway refund execution.',
              }),
              refundId
            );
          return {
            ok: false,
            errorStatus: 400,
            error: 'Paystack secret key is not configured for automated gateway refund execution. Configure Paystack keys or submit a Manual Accounting Adjustment.',
            refundId,
            refundRef,
            status: 'failed',
            executionMode: 'gateway' as const,
            gatewayExecuted: false,
          };
        }
        await db
          .prepare(
            `UPDATE subscription_refund_requests
             SET status = 'failed', reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ?, provider_response_json = ?
             WHERE id = ?`
          )
          .run(
            params.actorUserId,
            params.actorName,
            params.now,
            JSON.stringify({
              executionMode: 'gateway',
              gatewayExecuted: false,
              error: 'Paystack credentials not configured.',
            }),
            refundId
          );
        return {
          ok: false,
          errorStatus: 400,
          error: 'Paystack secret key is not configured for gateway refund execution.',
          refundId,
          refundRef,
          status: 'failed',
          executionMode: 'gateway' as const,
          gatewayExecuted: false,
        };
      }

      const adapter = getPaymentGatewayAdapter('paystack');
      try {
        const gwRes = await adapter.refundTransaction(config, {
          originalReference: String(params.payment.payment_ref),
          amount: refundAmount,
          currency: String(params.payment.currency || 'NGN'),
          reason,
          confirmSandbox: sandboxRequested,
        });

        if (gwRes.refunded && !gwRes.pending) {
          await db
            .prepare(
              `UPDATE subscription_refund_requests
               SET status = 'completed', reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ?, completed_at = ?,
                   provider_refund_ref = ?, provider_response_json = ?
               WHERE id = ?`
            )
            .run(
              params.actorUserId,
              params.actorName,
              params.now,
              params.now,
              gwRes.refundRef,
              JSON.stringify({ ...gwRes, executionMode: 'gateway', gatewayExecuted: true }),
              refundId
            );

          await applyRefundAccountingEffects(db, {
            refundId,
            refundRef,
            providerRefundRef: gwRes.refundRef,
            executionLabel: 'Paystack Gateway Refund',
            payment: params.payment,
            refundAmount,
            reason,
            revokeLicence,
            actorUserId: params.actorUserId,
            actorName: params.actorName,
            now: params.now,
          });

          return {
            ok: true,
            refundId,
            refundRef,
            providerRefundRef: gwRes.refundRef,
            status: 'completed',
            executionMode: 'gateway' as const,
            gatewayExecuted: true,
            refundAmount,
          };
        }

        // Pending or uncertain: remain in 'processing' until webhook or reconcile confirms!
        await db
          .prepare(
            `UPDATE subscription_refund_requests
             SET status = 'processing', reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ?,
                 provider_refund_ref = ?, provider_response_json = ?
             WHERE id = ?`
          )
          .run(
            params.actorUserId,
            params.actorName,
            params.now,
            gwRes.refundRef,
            JSON.stringify({ ...gwRes, executionMode: 'gateway', gatewayExecuted: true, gatewayPending: true }),
            refundId
          );

        await recordAuditLog(db, {
          businessId,
          actorUserId: params.actorUserId,
          actorName: params.actorName,
          action: 'subscription_refund_submitted_pending',
          entityType: 'subscription_refund_request',
          entityId: refundId,
          newValue: {
            refundRef,
            providerRefundRef: gwRes.refundRef,
            providerStatus: gwRes.providerStatus,
            amount: refundAmount,
          },
        });

        return {
          ok: true,
          pending: true,
          refundId,
          refundRef,
          providerRefundRef: gwRes.refundRef,
          status: 'processing',
          executionMode: 'gateway' as const,
          gatewayExecuted: true,
          message: gwRes.message,
          refundAmount,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Paystack refund request failed';
        await db
          .prepare(
            `UPDATE subscription_refund_requests
             SET status = 'failed', reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ?,
                 provider_response_json = ?
             WHERE id = ?`
          )
          .run(
            params.actorUserId,
            params.actorName,
            params.now,
            JSON.stringify({ executionMode: 'gateway', gatewayExecuted: false, error: message }),
            refundId
          );
        await recordAuditLog(db, {
          businessId,
          actorUserId: params.actorUserId,
          actorName: params.actorName,
          action: 'subscription_refund_gateway_failed',
          entityType: 'subscription_refund_request',
          entityId: refundId,
          newValue: { refundRef, paymentId: params.payment.id, error: message },
        });
        return {
          ok: false,
          errorStatus: err instanceof DomainError ? err.status : 502,
          error: message,
          refundId,
          refundRef,
          status: 'failed',
          executionMode: 'gateway' as const,
          gatewayExecuted: false,
        };
      }
    }

    if (process.env.NODE_ENV === 'production') {
      throw new DomainError(
        'Paystack secret key is not configured for gateway refunds. Configure GNV Paystack credentials or explicitly choose Manual Accounting Adjustment.',
        400,
        'GATEWAY_NOT_CONFIGURED'
      );
    }
  }

  // Explicit Manual Accounting Adjustment (off-gateway bank transfer / manual adjustment or explicit override)
  const manualRef = `MANUAL-${refundRef}`;
  await db
    .prepare(
      `UPDATE subscription_refund_requests
       SET status = 'completed', reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ?, completed_at = ?,
           provider_refund_ref = ?, provider_response_json = ?
       WHERE id = ?`
    )
    .run(
      params.actorUserId,
      params.actorName,
      params.now,
      params.now,
      manualRef,
      JSON.stringify({
        executionMode: 'manual_accounting_adjustment',
        gatewayExecuted: false,
        label: 'Manual Accounting Adjustment',
        reason,
      }),
      refundId
    );

  await applyRefundAccountingEffects(db, {
    refundId,
    refundRef,
    providerRefundRef: manualRef,
    executionLabel: 'Manual Accounting Adjustment',
    payment: params.payment,
    refundAmount,
    reason,
    revokeLicence,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    now: params.now,
  });

  return {
    ok: true,
    refundId,
    refundRef,
    providerRefundRef: manualRef,
    status: 'completed',
    executionMode: 'manual_accounting_adjustment' as const,
    gatewayExecuted: false,
    refundAmount,
  };
}

export async function decideSubscriptionRefundRequest(
  db: DbClient,
  params: {
    requestId: string;
    decision: 'approve' | 'reject';
    reason?: string;
    executionMode?: 'gateway' | 'manual_adjustment';
    confirmSandbox?: boolean;
    actorUserId: string;
    actorName: string;
  }
) {
  const reqRow = (await db
    .prepare(`SELECT * FROM subscription_refund_requests WHERE id = ?`)
    .get(params.requestId)) as Record<string, unknown> | undefined;
  if (!reqRow) throw new DomainError('Refund request not found.', 404);
  if (String(reqRow.status) !== 'pending_review') {
    throw new DomainError(`Refund request is already ${reqRow.status} and cannot be re-executed.`, 400, 'ALREADY_PROCESSED');
  }

  // Two-person approval enforcement on refund queue decisions
  if (String(reqRow.requested_by_user_id || '') === params.actorUserId) {
    throw new DomainError(
      'Two-person approval required: you cannot approve or reject a refund request you initiated.',
      403,
      'SELF_APPROVAL_FORBIDDEN'
    );
  }

  const now = nowIso();
  if (params.decision === 'reject') {
    const rejectReason = String(params.reason || 'Rejected after billing review').trim();
    await db
      .prepare(
        `UPDATE subscription_refund_requests
         SET status = 'rejected', reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ?, provider_response_json = ?
         WHERE id = ?`
      )
      .run(params.actorUserId, params.actorName, now, JSON.stringify({ rejectReason }), params.requestId);

    await recordAuditLog(db, {
      businessId: String(reqRow.business_id),
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'subscription_refund_rejected',
      entityType: 'subscription_refund_request',
      entityId: params.requestId,
      newValue: { refundRef: reqRow.refund_ref, reason: rejectReason },
    });
    return { ok: true, status: 'rejected' };
  }

  const pay = (await db
    .prepare(`SELECT * FROM subscription_payments WHERE id = ?`)
    .get(String(reqRow.payment_id))) as Record<string, unknown> | undefined;
  if (!pay || String(pay.status) === 'refunded') {
    throw new DomainError('Underlying payment is no longer eligible for refund.', 400);
  }

  // Prevent race/over-refund across active/completed refund records excluding this request
  const otherRefundedRow = (await db
    .prepare(
      `SELECT COALESCE(SUM(refund_amount), 0) AS used
       FROM subscription_refund_requests
       WHERE payment_id = ? AND id != ? AND status IN ('approved', 'processing', 'completed')`
    )
    .get(String(reqRow.payment_id), params.requestId)) as { used?: number } | undefined;
  const remaining = Number(pay.amount || 0) - Number(otherRefundedRow?.used || 0);
  if (Number(reqRow.refund_amount || 0) > remaining + 0.01) {
    throw new DomainError(
      `Approved refund amount exceeds remaining refundable payment balance (${Math.max(0, remaining)}).`,
      400,
      'REFUND_EXCEEDS_PAYMENT'
    );
  }

  const claimRes = await db
    .prepare(
      `UPDATE subscription_refund_requests
       SET status = 'processing', reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ?
       WHERE id = ? AND status = 'pending_review'`
    )
    .run(params.actorUserId, params.actorName, now, params.requestId);
  if (claimRes.changes !== 1) {
    throw new DomainError('Refund request has already been claimed or processed.', 409, 'ALREADY_PROCESSED');
  }

  const mergedReason = String(params.reason || reqRow.reason);
  return executeApprovedSubscriptionRefund(db, {
    refundRow: { ...reqRow, status: 'processing', reason: mergedReason },
    payment: pay,
    executionMode: params.executionMode,
    confirmSandbox: params.confirmSandbox,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    now,
  });
}

export async function reconcileSubscriptionRefundRequest(
  db: DbClient,
  params: {
    requestId: string;
    confirmSandbox?: boolean;
    actorUserId: string;
    actorName: string;
  }
) {
  const reqRow = (await db
    .prepare(`SELECT * FROM subscription_refund_requests WHERE id = ?`)
    .get(params.requestId)) as Record<string, unknown> | undefined;
  if (!reqRow) throw new DomainError('Refund request not found.', 404);
  if (String(reqRow.status) === 'completed') {
    return { ok: true, status: 'completed', deduplicated: true, refundRef: String(reqRow.refund_ref) };
  }
  if (String(reqRow.status) !== 'processing') {
    throw new DomainError(`Only processing refunds can be reconciled (current status: ${reqRow.status}).`, 400);
  }

  const pay = (await db
    .prepare(`SELECT * FROM subscription_payments WHERE id = ?`)
    .get(String(reqRow.payment_id))) as Record<string, unknown> | undefined;
  if (!pay) throw new DomainError('Original subscription payment not found.', 404);

  const { config } = await buildPlatformPaystackConfig(db);
  const adapter = getPaymentGatewayAdapter('paystack');
  const rec = await adapter.reconcileRefundTransaction(config, {
    originalReference: String(pay.payment_ref),
    refundRef: reqRow.provider_refund_ref ? String(reqRow.provider_refund_ref) : undefined,
    amount: Number(reqRow.refund_amount || 0),
    confirmSandbox: process.env.NODE_ENV !== 'production' && Boolean(params.confirmSandbox),
  });

  const now = nowIso();
  if (rec.state === 'confirmed') {
    const upd = await db
      .prepare(
        `UPDATE subscription_refund_requests
         SET status = 'completed', completed_at = ?, provider_refund_ref = ?, provider_response_json = ?
         WHERE id = ? AND status = 'processing'`
      )
      .run(
        now,
        rec.refundRef || reqRow.provider_refund_ref || null,
        JSON.stringify({ ...rec, executionMode: 'gateway', gatewayExecuted: true }),
        params.requestId
      );
    if (upd.changes !== 1) {
      return { ok: true, status: 'completed', deduplicated: true, refundRef: String(reqRow.refund_ref) };
    }
    await applyRefundAccountingEffects(db, {
      refundId: String(reqRow.id),
      refundRef: String(reqRow.refund_ref),
      providerRefundRef: rec.refundRef || String(reqRow.refund_ref),
      executionLabel: 'Paystack Gateway Refund (Reconciled)',
      payment: pay,
      refundAmount: Number(reqRow.refund_amount || 0),
      reason: String(reqRow.reason || ''),
      revokeLicence: Number(reqRow.revoke_licence ?? 1) === 1,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      now,
    });
    return {
      ok: true,
      status: 'completed',
      refundRef: String(reqRow.refund_ref),
      providerRefundRef: rec.refundRef,
      executionMode: 'gateway' as const,
      gatewayExecuted: true,
    };
  }

  if (rec.state === 'failed') {
    await db
      .prepare(
        `UPDATE subscription_refund_requests
         SET status = 'failed', provider_response_json = ?
         WHERE id = ?`
      )
      .run(JSON.stringify({ ...rec, executionMode: 'gateway', gatewayExecuted: true }), params.requestId);
    return { ok: false, status: 'failed', error: rec.message, refundRef: String(reqRow.refund_ref) };
  }

  await db
    .prepare(`UPDATE subscription_refund_requests SET provider_response_json = ? WHERE id = ?`)
    .run(JSON.stringify({ ...rec, executionMode: 'gateway', gatewayExecuted: true, gatewayPending: true }), params.requestId);
  return { ok: true, status: 'processing', pending: true, message: rec.message, refundRef: String(reqRow.refund_ref) };
}

export async function applyRefundAccountingEffects(
  db: DbClient,
  params: {
    refundId: string;
    refundRef: string;
    providerRefundRef?: string;
    executionLabel?: string;
    payment: Record<string, unknown>;
    refundAmount: number;
    reason: string;
    revokeLicence: boolean;
    actorUserId: string;
    actorName: string;
    now: string;
  }
) {
  const businessId = String(params.payment.business_id);
  const paymentId = String(params.payment.id);
  const invoiceId = String(params.payment.invoice_id);
  const subscriptionId = params.payment.subscription_id ? String(params.payment.subscription_id) : null;
  const currency = String(params.payment.currency || 'NGN').toUpperCase();
  const originalAmount = Number(params.payment.amount || 0);

  const totalCompletedRow = (await db
    .prepare(
      `SELECT COALESCE(SUM(ABS(amount)), 0) AS already_posted
       FROM platform_subscription_ledger
       WHERE payment_id = ? AND entry_type = 'refund'`
    )
    .get(paymentId)) as { already_posted?: number } | undefined;
  const alreadyPosted = Number(totalCompletedRow?.already_posted || 0);

  const dupForReq = await db
    .prepare(
      `SELECT id FROM platform_subscription_ledger
       WHERE (refund_ref = ? OR refund_ref = ?) AND entry_type = 'refund'
       LIMIT 1`
    )
    .get(params.refundRef, params.providerRefundRef || params.refundRef);
  if (dupForReq) {
    return;
  }

  const cumulativeRefunded = alreadyPosted + Math.abs(params.refundAmount);
  const isFullRefund = cumulativeRefunded + 0.01 >= originalAmount;

  if (isFullRefund) {
    await db
      .prepare(`UPDATE subscription_payments SET status = 'refunded', rejection_reason = ? WHERE id = ?`)
      .run(params.reason, paymentId);
    await db.prepare(`UPDATE subscription_invoices SET status = 'refunded' WHERE id = ?`).run(invoiceId);
  }

  const recStatus =
    params.executionLabel && params.executionLabel.includes('Gateway') ? 'matched' : 'manual_reconciled';
  const noteText = params.executionLabel ? `[${params.executionLabel}] ${params.reason}` : params.reason;

  // Record a separate negative refund ledger entry; NEVER erase the original paid transaction
  await db
    .prepare(
      `INSERT INTO platform_subscription_ledger
       (id, invoice_ref, business_id, subscription_id, invoice_id, payment_id, plan_name, billing_period,
        entry_type, amount, currency, status, provider, payment_ref, refund_ref, reconciliation_status, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'annual', 'refund', ?, ?, 'refunded', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      newId('psl'),
      `${params.refundRef}-${Date.now().toString(36)}`,
      businessId,
      subscriptionId,
      invoiceId,
      paymentId,
      params.executionLabel || 'Subscription Refund',
      -Math.abs(params.refundAmount),
      currency,
      String(params.payment.provider || ''),
      String(params.payment.payment_ref || ''),
      params.providerRefundRef || params.refundRef,
      recStatus,
      noteText,
      params.now
    );

  if (params.revokeLicence && isFullRefund && subscriptionId) {
    await db
      .prepare(
        `UPDATE licences
         SET status = 'cancelled', revoked_at = ?, revoked_by_user_id = ?, revocation_reason = ?, updated_at = ?
         WHERE subscription_id = ? AND status != 'cancelled'`
      )
      .run(params.now, params.actorUserId, `Refund ${params.refundRef}: ${params.reason}`, params.now, subscriptionId);
    await db
      .prepare(
        `UPDATE subscriptions
         SET status = 'cancelled', cancelled_at = ?, cancellation_reason = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(params.now, `Refund ${params.refundRef}: ${params.reason}`, params.now, subscriptionId);
  }

  await recordAuditLog(db, {
    businessId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'platform_subscription_refunded',
    entityType: 'subscription_refund_request',
    entityId: params.refundId,
    newValue: {
      refundRef: params.refundRef,
      providerRefundRef: params.providerRefundRef || params.refundRef,
      executionLabel: params.executionLabel || 'Subscription Refund',
      paymentId,
      amount: params.refundAmount,
      currency,
      revokedLicence: params.revokeLicence && isFullRefund,
      reason: params.reason,
    },
  });
}

export async function exportGnvFinanceReport(
  db: DbClient,
  format: 'csv' | 'xlsx' | 'pdf',
  filters: FinanceFilterParams
): Promise<{ body: Uint8Array | string; mimeType: string; filename: string }> {
  const report = await getGnvFinancialIntelligence(db, filters);
  const stamp = new Date().toISOString().slice(0, 10);

  if (format === 'xlsx') {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'GNV Worldwide • HOSPITALITY OS';
    const sumSheet = wb.addWorksheet('Currency Summary');
    sumSheet.columns = [
      { header: 'Currency', key: 'currency', width: 12 },
      { header: 'Collected Revenue', key: 'totalRevenueCollected', width: 20 },
      { header: 'Month Collected', key: 'revenueThisMonth', width: 18 },
      { header: 'Year Collected', key: 'revenueThisYear', width: 18 },
      { header: 'ARR', key: 'arr', width: 18 },
      { header: 'MRR', key: 'mrr', width: 18 },
      { header: 'Refunds Recorded', key: 'refundsTotal', width: 18 },
      { header: 'Actual Gateway Refunds', key: 'gatewayRefundsCompleted', width: 22 },
      { header: 'Completed Manual Adjustments', key: 'manualAdjustmentsCompleted', width: 26 },
      { header: 'Reconciled Manual Adjustments', key: 'reconciledManualAdjustmentsAmount', width: 26 },
      { header: 'Pending Gateway Refunds', key: 'pendingGatewayRefundsAmount', width: 22 },
      { header: 'Failed Gateway Refunds', key: 'failedGatewayRefundsAmount', width: 22 },
      { header: 'Net Collected Revenue', key: 'netCollectedRevenue', width: 22 },
      { header: 'Outstanding Invoices', key: 'outstandingInvoicesAmount', width: 20 },
      { header: 'Overdue Invoices', key: 'overdueInvoicesAmount', width: 18 },
    ];
    for (const c of report.currencies) {
      sumSheet.addRow(c);
    }

    const ledgerSheet = wb.addWorksheet('Financial Ledger');
    ledgerSheet.columns = [
      { header: 'Ledger Ref', key: 'invoice_ref', width: 24 },
      { header: 'Business', key: 'business_name', width: 26 },
      { header: 'Entry Type', key: 'entry_type', width: 14 },
      { header: 'Execution Mode', key: 'executionMode', width: 28 },
      { header: 'Transaction Classification', key: 'transactionClassification', width: 34 },
      { header: 'Amount', key: 'amount', width: 16 },
      { header: 'Currency', key: 'currency', width: 12 },
      { header: 'Provider', key: 'provider', width: 16 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Reconciliation', key: 'reconciliation_status', width: 18 },
      { header: 'Notes', key: 'notes', width: 36 },
      { header: 'Timestamp', key: 'created_at', width: 24 },
    ];
    for (const row of report.ledgerEntries) {
      ledgerSheet.addRow(row);
    }

    const refundSheet = wb.addWorksheet('Refunds & Adjustments');
    refundSheet.columns = [
      { header: 'Refund Ref', key: 'refund_ref', width: 24 },
      { header: 'Business', key: 'business_name', width: 26 },
      { header: 'Payment Ref', key: 'payment_ref', width: 22 },
      { header: 'Amount', key: 'refund_amount', width: 16 },
      { header: 'Currency', key: 'currency', width: 12 },
      { header: 'Provider', key: 'provider', width: 16 },
      { header: 'Status', key: 'status', width: 16 },
      { header: 'Execution Mode', key: 'exportExecutionMode', width: 28 },
      { header: 'Transaction Classification', key: 'transactionClassification', width: 34 },
      { header: 'Gateway Executed', key: 'gatewayExecuted', width: 16 },
      { header: 'Lifecycle', key: 'lifecycleLabel', width: 26 },
      { header: 'Internal Reason / Notes', key: 'reason', width: 36 },
      { header: 'Requested At', key: 'created_at', width: 24 },
    ];
    for (const rr of report.refundRequests) {
      refundSheet.addRow(rr);
    }

    const buf = await wb.xlsx.writeBuffer();
    return {
      body: new Uint8Array(buf as ArrayBuffer),
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `gnv-financial-intelligence-${stamp}.xlsx`,
    };
  }

  if (format === 'pdf') {
    const doc = new jsPDF({ orientation: 'landscape', compress: false });
    doc.setFontSize(14);
    doc.text('GNV Worldwide — HOSPITALITY OS Financial Intelligence Summary', 14, 16);
    doc.setFontSize(9);
    doc.text(`Generated UTC: ${new Date().toISOString()} • SaaS Subscription Collections Only (Separated from Tenant Sales)`, 14, 22);

    autoTable(doc, {
      startY: 28,
      head: [[
        'Currency',
        'Collected',
        'ARR',
        'MRR',
        'Actual Gw Refunds',
        'Completed Manual Adj.',
        'Reconciled Manual Adj.',
        'Pending Gw Refunds',
        'Failed Gw Refunds',
        'Net Collected',
      ]],
      body: report.currencies.map((c) => [
        c.currency,
        String(c.totalRevenueCollected),
        String(c.arr),
        String(c.mrr),
        String(c.gatewayRefundsCompleted),
        String(c.manualAdjustmentsCompleted),
        String(c.reconciledManualAdjustmentsAmount),
        String(c.pendingGatewayRefundsAmount),
        String(c.failedGatewayRefundsAmount),
        String(c.netCollectedRevenue),
      ]),
    });

    const docWithY = doc as unknown as { lastAutoTable?: { finalY?: number } };
    const afterSummaryY = (docWithY.lastAutoTable?.finalY ?? 60) + 8;
    autoTable(doc, {
      startY: afterSummaryY,
      head: [[
        'Ledger Ref',
        'Business',
        'Entry Type',
        'Execution Mode',
        'Transaction Classification',
        'Amount',
        'Currency',
        'Reconciliation',
        'Notes',
      ]],
      body: report.ledgerEntries.map((r) => [
        String((r as Record<string, unknown>).invoice_ref || ''),
        String((r as Record<string, unknown>).business_name || ''),
        String((r as Record<string, unknown>).entry_type || 'charge'),
        String(r.executionMode || ''),
        String(r.transactionClassification || ''),
        String((r as Record<string, unknown>).amount || 0),
        String((r as Record<string, unknown>).currency || ''),
        String((r as Record<string, unknown>).reconciliation_status || 'unreconciled'),
        String(r.notes || ''),
      ]),
    });

    const afterLedgerY = (docWithY.lastAutoTable?.finalY ?? afterSummaryY + 30) + 8;
    autoTable(doc, {
      startY: afterLedgerY,
      head: [[
        'Refund Ref',
        'Business',
        'Amount',
        'Currency',
        'Status',
        'Execution Mode',
        'Transaction Classification',
        'Lifecycle',
        'Internal Notes',
      ]],
      body: report.refundRequests.map((rr) => [
        String((rr as Record<string, unknown>).refund_ref || ''),
        String((rr as Record<string, unknown>).business_name || ''),
        String((rr as Record<string, unknown>).refund_amount || 0),
        String((rr as Record<string, unknown>).currency || ''),
        String((rr as Record<string, unknown>).status || ''),
        String(rr.exportExecutionMode || ''),
        String(rr.transactionClassification || ''),
        String(rr.lifecycleLabel || ''),
        String(rr.reason || ''),
      ]),
    });

    const out = doc.output('arraybuffer');
    return {
      body: new Uint8Array(out),
      mimeType: 'application/pdf',
      filename: `gnv-financial-summary-${stamp}.pdf`,
    };
  }

  const csvCell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const ledgerHeader =
    'ledger_ref,business_id,business_name,entry_type,execution_mode,transaction_classification,amount,currency,provider,status,reconciliation_status,notes,created_at';
  const ledgerLines = report.ledgerEntries.map((r) => {
    const row = r as Record<string, unknown>;
    return [
      row.invoice_ref,
      row.business_id,
      row.business_name,
      row.entry_type || 'charge',
      r.executionMode,
      r.transactionClassification,
      row.amount,
      row.currency,
      row.provider || '',
      row.status,
      row.reconciliation_status || 'unreconciled',
      r.notes ?? '',
      row.created_at,
    ]
      .map(csvCell)
      .join(',');
  });

  const summaryHeader =
    'currency,collected_revenue,gateway_refunds_completed,manual_adjustments_completed,reconciled_manual_adjustments,pending_gateway_refunds,failed_gateway_refunds,refunds_total,net_collected_revenue';
  const summaryLines = report.currencies.map((c) =>
    [
      c.currency,
      c.totalRevenueCollected,
      c.gatewayRefundsCompleted,
      c.manualAdjustmentsCompleted,
      c.reconciledManualAdjustmentsAmount,
      c.pendingGatewayRefundsAmount,
      c.failedGatewayRefundsAmount,
      c.refundsTotal,
      c.netCollectedRevenue,
    ]
      .map(csvCell)
      .join(',')
  );

  const refundHeader =
    'refund_ref,business_id,business_name,payment_ref,amount,currency,provider,status,execution_mode,transaction_classification,gateway_executed,lifecycle,internal_notes,created_at';
  const refundLines = report.refundRequests.map((rr) => {
    const row = rr as Record<string, unknown>;
    return [
      row.refund_ref,
      row.business_id,
      row.business_name,
      row.payment_ref || '',
      row.refund_amount,
      row.currency,
      row.provider || '',
      row.status,
      rr.exportExecutionMode,
      rr.transactionClassification,
      rr.gatewayExecuted ? 'true' : 'false',
      rr.lifecycleLabel,
      rr.reason ?? '',
      row.created_at,
    ]
      .map(csvCell)
      .join(',');
  });

  return {
    body: [
      ledgerHeader,
      ...ledgerLines,
      '',
      '# CURRENCY_SUMMARY',
      summaryHeader,
      ...summaryLines,
      '',
      '# REFUND_REQUESTS_LIFECYCLE',
      refundHeader,
      ...refundLines,
    ].join('\n'),
    mimeType: 'text/csv; charset=utf-8',
    filename: `gnv-financial-ledger-${stamp}.csv`,
  };
}
