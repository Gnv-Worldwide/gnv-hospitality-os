import ExcelJS from 'exceljs';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { recordAuditLog } from '@/lib/domain/audit';
import { DomainError, generateRef } from '@/lib/utils/format';

export interface CurrencyRevenueSummary {
  currency: string;
  totalRevenueCollected: number;
  revenueThisMonth: number;
  revenueThisYear: number;
  arr: number;
  mrr: number;
  refundsTotal: number;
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
  granularity?: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'annual';
  page?: number;
  pageSize?: number;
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

  const wherePay: string[] = ['1 = 1'];
  const argsPay: unknown[] = [];
  if (filters.currency && filters.currency !== 'ALL') {
    wherePay.push(`UPPER(sp.currency) = ?`);
    argsPay.push(filters.currency.trim().toUpperCase());
  }
  if (filters.fromDate) {
    wherePay.push(`sp.created_at >= ?`);
    argsPay.push(filters.fromDate);
  }
  if (filters.toDate) {
    wherePay.push(`sp.created_at <= ?`);
    argsPay.push(`${filters.toDate}T23:59:59.999Z`);
  }
  if (filters.planCode && filters.planCode !== 'ALL') {
    wherePay.push(`(si.plan_id = ? OR EXISTS (SELECT 1 FROM subscription_plans pl WHERE pl.id = si.plan_id AND pl.code = ?))`);
    argsPay.push(filters.planCode, filters.planCode);
  }
  if (filters.category && filters.category !== 'ALL') {
    wherePay.push(`LOWER(b.category) = LOWER(?)`);
    argsPay.push(filters.category);
  }
  if (filters.provider && filters.provider !== 'ALL') {
    wherePay.push(`sp.provider = ?`);
    argsPay.push(filters.provider);
  }

  const [
    currencyTotalsRows,
    refundLedgerRows,
    activeSubsRows,
    invoiceCountsRow,
    outstandingCurrencyRows,
    overdueCurrencyRows,
    subHealthRow,
    paymentRows,
    ledgerEntries,
    refundRequests,
    reconciliationRecords,
    webhookStatsRows,
  ] = await Promise.all([
    // Collected revenue strictly from verified settled 'paid' subscription payments
    db
      .prepare(
        `SELECT UPPER(sp.currency) AS currency,
                COALESCE(SUM(CASE WHEN sp.status = 'paid' THEN sp.amount ELSE 0 END), 0) AS gross_collected,
                COALESCE(SUM(CASE WHEN sp.status = 'paid' AND SUBSTR(COALESCE(CAST(sp.verified_at AS TEXT), CAST(sp.created_at AS TEXT)), 1, 7) = ? THEN sp.amount ELSE 0 END), 0) AS collected_month,
                COALESCE(SUM(CASE WHEN sp.status = 'paid' AND SUBSTR(COALESCE(CAST(sp.verified_at AS TEXT), CAST(sp.created_at AS TEXT)), 1, 4) = ? THEN sp.amount ELSE 0 END), 0) AS collected_year,
                COALESCE(SUM(CASE WHEN sp.status = 'refunded' THEN sp.amount ELSE 0 END), 0) AS legacy_refunded,
                SUM(CASE WHEN sp.status = 'paid' THEN 1 ELSE 0 END) AS successful_attempts,
                SUM(CASE WHEN sp.status IN ('failed', 'rejected') THEN 1 ELSE 0 END) AS failed_attempts
         FROM subscription_payments sp
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         JOIN businesses b ON b.id = sp.business_id
         WHERE ${wherePay.join(' AND ')}
         GROUP BY UPPER(sp.currency)`
      )
      .all(monthPrefix, yearPrefix, ...argsPay) as Promise<Array<Record<string, unknown>>>,

    // Dedicated refund entries recorded in platform_subscription_ledger (without erasing original payments)
    db
      .prepare(
        `SELECT UPPER(currency) AS currency,
                COALESCE(SUM(ABS(amount)), 0) AS refunded_total,
                COUNT(*) AS refund_count
         FROM platform_subscription_ledger
         WHERE entry_type = 'refund' OR status = 'refunded'
         GROUP BY UPPER(currency)`
      )
      .all() as Promise<Array<Record<string, unknown>>>,

    // ARR/MRR from active paid non-trial subscriptions grouped by currency
    db
      .prepare(
        `SELECT UPPER(currency) AS currency,
                billing_interval,
                annual_price
         FROM subscriptions
         WHERE status IN ('active', 'expiring_soon')
           AND COALESCE(is_trial, 0) = 0`
      )
      .all() as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT
           SUM(CASE WHEN status IN ('unpaid', 'pending_verification') THEN 1 ELSE 0 END) AS outstanding_count,
           SUM(CASE WHEN status = 'unpaid' AND due_date < ? THEN 1 ELSE 0 END) AS overdue_count
         FROM subscription_invoices`
      )
      .get(nowIsoStr) as Promise<Record<string, unknown> | undefined>,

    db
      .prepare(
        `SELECT UPPER(currency) AS currency, COALESCE(SUM(total_amount), 0) AS amt
         FROM subscription_invoices
         WHERE status IN ('unpaid', 'pending_verification')
         GROUP BY UPPER(currency)`
      )
      .all() as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT UPPER(currency) AS currency, COALESCE(SUM(total_amount), 0) AS amt
         FROM subscription_invoices
         WHERE status = 'unpaid' AND due_date < ?
         GROUP BY UPPER(currency)`
      )
      .all(nowIsoStr) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT
           COUNT(DISTINCT CASE WHEN status IN ('active', 'expiring_soon') AND COALESCE(is_trial, 0) = 0 THEN business_id END) AS active_paying_businesses,
           COUNT(DISTINCT CASE WHEN status IN ('active', 'expiring_soon') AND COALESCE(is_trial, 0) = 1 THEN business_id END) AS trial_businesses,
           COUNT(DISTINCT CASE WHEN status = 'expired' THEN business_id END) AS expired_subscriptions,
           COUNT(DISTINCT CASE WHEN status IN ('active', 'expiring_soon', 'grace_period') AND expires_at IS NOT NULL AND expires_at <= ? THEN business_id END) AS renewals_due,
           COUNT(DISTINCT CASE WHEN status = 'cancelled' THEN business_id END) AS cancelled_subscriptions
         FROM subscriptions`
      )
      .get(in30DaysIso) as Promise<Record<string, unknown> | undefined>,

    db
      .prepare(
        `SELECT sp.id, sp.payment_ref, sp.invoice_id, sp.business_id, sp.subscription_id,
                sp.provider, sp.amount, UPPER(sp.currency) AS currency, sp.status, sp.provider_ref,
                sp.verified_at, sp.created_at,
                b.name AS business_name, b.category AS business_category,
                si.invoice_number, si.plan_name, si.billing_action,
                COALESCE(sub.billing_interval, 'annual') AS billing_interval
         FROM subscription_payments sp
         JOIN businesses b ON b.id = sp.business_id
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         LEFT JOIN subscriptions sub ON sub.id = sp.subscription_id
         WHERE ${wherePay.join(' AND ')}
         ORDER BY sp.created_at DESC
         LIMIT 500`
      )
      .all(...argsPay) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT l.*, b.name AS business_name, b.category AS business_category
         FROM platform_subscription_ledger l
         JOIN businesses b ON b.id = l.business_id
         ORDER BY l.created_at DESC
         LIMIT 300`
      )
      .all() as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT rr.*, b.name AS business_name, sp.payment_ref, si.invoice_number
         FROM subscription_refund_requests rr
         JOIN businesses b ON b.id = rr.business_id
         JOIN subscription_payments sp ON sp.id = rr.payment_id
         JOIN subscription_invoices si ON si.id = rr.invoice_id
         ORDER BY rr.created_at DESC
         LIMIT 100`
      )
      .all() as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT gr.*, b.name AS business_name
         FROM gnv_reconciliation_records gr
         LEFT JOIN businesses b ON b.id = gr.business_id
         ORDER BY CASE WHEN gr.status = 'open' THEN 0 ELSE 1 END, gr.created_at DESC
         LIMIT 150`
      )
      .all() as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT status, COUNT(*) AS cnt, COALESCE(SUM(retry_count), 0) AS retries
         FROM payment_webhook_events
         WHERE scope = 'platform_subscription'
         GROUP BY status`
      )
      .all() as Promise<Array<Record<string, unknown>>>,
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
    c.refundsTotal = Number(row.legacy_refunded || 0);
    successfulPaymentAttempts += Number(row.successful_attempts || 0);
    failedPaymentAttempts += Number(row.failed_attempts || 0);
  }

  for (const row of refundLedgerRows) {
    const c = ensureCurr(String(row.currency || 'NGN'));
    const ledgerRef = Number(row.refunded_total || 0);
    if (ledgerRef > c.refundsTotal) {
      c.refundsTotal = ledgerRef;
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
    ensureCurr('NGN');
  }

  // Time series & multi-axis segmentation grouped strictly by currency
  const timeSeriesMap = new Map<string, { bucket: string; currency: string; amount: number; count: number }>();
  const byPlanMap = new Map<string, { label: string; currency: string; amount: number; count: number }>();
  const byCategoryMap = new Map<string, { label: string; currency: string; amount: number; count: number }>();
  const byProviderMap = new Map<string, { label: string; currency: string; amount: number; count: number }>();
  const byPeriodMap = new Map<string, { label: string; currency: string; amount: number; count: number }>();
  const byActionMap = new Map<string, { label: string; currency: string; amount: number; count: number }>();

  const bump = (
    map: Map<string, { label: string; currency: string; amount: number; count: number }>,
    label: string,
    currency: string,
    amount: number
  ) => {
    const k = `${label}::${currency}`;
    const prev = map.get(k) || { label, currency, amount: 0, count: 0 };
    prev.amount += amount;
    prev.count += 1;
    map.set(k, prev);
  };

  for (const p of paymentRows) {
    if (String(p.status) !== 'paid') continue;
    const curr = String(p.currency || 'NGN').toUpperCase();
    const amt = Number(p.amount || 0);
    const ts = String(p.verified_at || p.created_at || '');
    const bucket = isoBucketKey(ts, granularity);
    const tKey = `${bucket}::${curr}`;
    const tPrev = timeSeriesMap.get(tKey) || { bucket, currency: curr, amount: 0, count: 0 };
    tPrev.amount += amt;
    tPrev.count += 1;
    timeSeriesMap.set(tKey, tPrev);

    bump(byPlanMap, String(p.plan_name || 'Unknown'), curr, amt);
    bump(byCategoryMap, String(p.business_category || 'Other'), curr, amt);
    bump(byProviderMap, String(p.provider || 'unknown'), curr, amt);
    bump(byPeriodMap, String(p.billing_interval || 'annual'), curr, amt);
    bump(byActionMap, String(p.billing_action || 'initial') === 'renewal' ? 'Renewal' : 'New Subscription / Upgrade', curr, amt);
  }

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
      byPlan: Array.from(byPlanMap.values()),
      byCategory: Array.from(byCategoryMap.values()),
      byPaymentMethod: Array.from(byProviderMap.values()),
      byBillingPeriod: Array.from(byPeriodMap.values()),
      byNewVsRenewal: Array.from(byActionMap.values()),
    },
    ledgerEntries,
    refundRequests,
    reconciliationRecords,
    webhookStats: webhookStatsRows,
  };
}

export async function runGnvPaymentReconciliation(
  db: DbClient,
  params: { actorUserId: string; actorName: string }
) {
  const now = nowIso();
  const [paidPayments, ledgerCharges, webhookEvents] = await Promise.all([
    db
      .prepare(
        `SELECT sp.id, sp.payment_ref, sp.invoice_id, sp.business_id, sp.provider, sp.amount, sp.currency, sp.status, sp.provider_ref
         FROM subscription_payments sp`
      )
      .all() as Promise<Array<Record<string, unknown>>>,
    db
      .prepare(
        `SELECT id, invoice_ref, business_id, payment_id, payment_ref, amount, currency, status, entry_type
         FROM platform_subscription_ledger
         WHERE entry_type = 'charge'`
      )
      .all() as Promise<Array<Record<string, unknown>>>,
    db
      .prepare(
        `SELECT id, provider, event_key, business_id, status, retry_count, payload_json
         FROM payment_webhook_events
         WHERE scope = 'platform_subscription'`
      )
      .all() as Promise<Array<Record<string, unknown>>>,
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
       WHERE payment_id = ? AND status IN ('approved', 'processing', 'completed')`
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
      `Refund amount (${requestedAmount}) exceeds remaining refundable balance (${originalAmount - alreadyRefunded}).`,
      400,
      'REFUND_EXCEEDS_PAYMENT'
    );
  }

  const now = nowIso();
  const refundId = newId('srf');
  const refundRef = generateRef('GNV-RFD');
  const revokeLicence = params.revokeLicence !== false;
  const status = params.executeImmediately ? 'completed' : 'pending_review';

  await db
    .prepare(
      `INSERT INTO subscription_refund_requests
       (id, refund_ref, business_id, subscription_id, invoice_id, payment_id, requested_by_user_id, requested_by_name,
        reviewed_by_user_id, reviewed_by_name, refund_amount, currency, reason, provider, status, revoke_licence, created_at, reviewed_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      String(pay.provider || ''),
      status,
      revokeLicence ? 1 : 0,
      now,
      params.executeImmediately ? now : null,
      params.executeImmediately ? now : null
    );

  if (params.executeImmediately) {
    await applyRefundAccountingEffects(db, {
      refundId,
      refundRef,
      payment: pay,
      refundAmount: requestedAmount,
      reason,
      revokeLicence,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      now,
    });
  } else {
    await recordAuditLog(db, {
      businessId: String(pay.business_id),
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'subscription_refund_requested',
      entityType: 'subscription_refund_request',
      entityId: refundId,
      newValue: { refundRef, paymentId: params.paymentId, refundAmount: requestedAmount, reason },
    });
  }

  return { ok: true, refundId, refundRef, status, refundAmount: requestedAmount };
}

export async function decideSubscriptionRefundRequest(
  db: DbClient,
  params: {
    requestId: string;
    decision: 'approve' | 'reject';
    reason?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const reqRow = (await db
    .prepare(`SELECT * FROM subscription_refund_requests WHERE id = ?`)
    .get(params.requestId)) as Record<string, unknown> | undefined;
  if (!reqRow) throw new DomainError('Refund request not found.', 404);
  if (String(reqRow.status) !== 'pending_review') {
    throw new DomainError(`Refund request is already ${reqRow.status}.`, 400);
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

  await db
    .prepare(
      `UPDATE subscription_refund_requests
       SET status = 'completed', reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ?, completed_at = ?
       WHERE id = ?`
    )
    .run(params.actorUserId, params.actorName, now, now, params.requestId);

  await applyRefundAccountingEffects(db, {
    refundId: String(reqRow.id),
    refundRef: String(reqRow.refund_ref),
    payment: pay,
    refundAmount: Number(reqRow.refund_amount),
    reason: String(params.reason || reqRow.reason),
    revokeLicence: Number(reqRow.revoke_licence ?? 1) === 1,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    now,
  });

  return { ok: true, status: 'completed', refundRef: String(reqRow.refund_ref) };
}

async function applyRefundAccountingEffects(
  db: DbClient,
  params: {
    refundId: string;
    refundRef: string;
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
  const isFullRefund = params.refundAmount + 0.01 >= originalAmount;

  if (isFullRefund) {
    await db
      .prepare(`UPDATE subscription_payments SET status = 'refunded', rejection_reason = ? WHERE id = ?`)
      .run(params.reason, paymentId);
    await db.prepare(`UPDATE subscription_invoices SET status = 'refunded' WHERE id = ?`).run(invoiceId);
  }

  // Record a separate negative refund ledger entry; NEVER erase the original paid transaction
  await db
    .prepare(
      `INSERT INTO platform_subscription_ledger
       (id, invoice_ref, business_id, subscription_id, invoice_id, payment_id, plan_name, billing_period,
        entry_type, amount, currency, status, provider, payment_ref, refund_ref, reconciliation_status, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Subscription Refund', 'annual', 'refund', ?, ?, 'refunded', ?, ?, ?, 'manual_reconciled', ?, ?)`
    )
    .run(
      newId('psl'),
      `${params.refundRef}-${Date.now().toString(36)}`,
      businessId,
      subscriptionId,
      invoiceId,
      paymentId,
      -Math.abs(params.refundAmount),
      currency,
      String(params.payment.provider || ''),
      String(params.payment.payment_ref || ''),
      params.refundRef,
      params.reason,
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
      { header: 'Amount', key: 'amount', width: 16 },
      { header: 'Currency', key: 'currency', width: 12 },
      { header: 'Provider', key: 'provider', width: 16 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Reconciliation', key: 'reconciliation_status', width: 18 },
      { header: 'Timestamp', key: 'created_at', width: 24 },
    ];
    for (const row of report.ledgerEntries) {
      ledgerSheet.addRow(row);
    }

    const buf = await wb.xlsx.writeBuffer();
    return {
      body: new Uint8Array(buf as ArrayBuffer),
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `gnv-financial-intelligence-${stamp}.xlsx`,
    };
  }

  if (format === 'pdf') {
    const doc = new jsPDF({ orientation: 'landscape' });
    doc.setFontSize(14);
    doc.text('GNV Worldwide — HOSPITALITY OS Financial Intelligence Summary', 14, 16);
    doc.setFontSize(9);
    doc.text(`Generated UTC: ${new Date().toISOString()} • SaaS Subscription Collections Only (Separated from Tenant Sales)`, 14, 22);

    autoTable(doc, {
      startY: 28,
      head: [['Currency', 'Collected', 'This Month', 'This Year', 'ARR', 'MRR', 'Refunds', 'Net Collected']],
      body: report.currencies.map((c) => [
        c.currency,
        String(c.totalRevenueCollected),
        String(c.revenueThisMonth),
        String(c.revenueThisYear),
        String(c.arr),
        String(c.mrr),
        String(c.refundsTotal),
        String(c.netCollectedRevenue),
      ]),
    });

    const out = doc.output('arraybuffer');
    return {
      body: new Uint8Array(out),
      mimeType: 'application/pdf',
      filename: `gnv-financial-summary-${stamp}.pdf`,
    };
  }

  const header = 'ledger_ref,business_id,business_name,entry_type,amount,currency,provider,status,reconciliation_status,created_at';
  const lines = report.ledgerEntries.map((r) =>
    [
      r.invoice_ref,
      r.business_id,
      r.business_name,
      r.entry_type || 'charge',
      r.amount,
      r.currency,
      r.provider || '',
      r.status,
      r.reconciliation_status || 'unreconciled',
      r.created_at,
    ]
      .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`)
      .join(',')
  );
  return {
    body: [header, ...lines].join('\n'),
    mimeType: 'text/csv; charset=utf-8',
    filename: `gnv-financial-ledger-${stamp}.csv`,
  };
}
