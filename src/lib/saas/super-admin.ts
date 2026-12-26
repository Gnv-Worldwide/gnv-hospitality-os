import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withPlatformAdminTransaction, withTransaction } from '@/lib/db/client';

function runAdminTx<T>(db: DbClient, actorUserId: string, fn: (tx: DbClient) => Promise<T>): Promise<T> {
  return db.dialect === 'postgres' ? withPlatformAdminTransaction(actorUserId, fn) : withTransaction(fn);
}
import { recordAuditLog } from '@/lib/domain/audit';
import { createOrExecuteSubscriptionRefund } from '@/lib/domain/gnv-finance';
import { evaluateProductionReadiness } from '@/lib/config/production-readiness';
import { DomainError, generateRef, safeJsonParse } from '@/lib/utils/format';
import { issueOrUpdateLicenceForSubscription, LicenceStatus } from './licensing';
import {
  DeferredSubscriptionNotice,
  deliverDeferredSubscriptionNotice,
  dispatchSubscriptionNotification,
} from './notifications';
import { ensureDefaultSubscriptionPlans, getSubscriptionPlanByCodeOrId, listSubscriptionPlans } from './plans';
import {
  activateOrRenewSubscriptionFromVerifiedPayment,
  addCalendarYears,
  addDays,
  ensureBusinessSubscriptionInitialized,
  formatRemainingTrialTime,
  getPlatformBankConfig,
  getPlatformGatewayPublicStatus,
  TRIAL_DURATION_DAYS,
} from './subscriptions';

import { buildSqlBusinessScopeFilter } from '@/lib/auth/platform-rbac';

export async function getSuperAdminOverview(
  db: DbClient,
  filters?: {
    search?: string;
    plan?: string;
    status?: string;
    dateFrom?: string;
    dateTo?: string;
    paymentMethod?: string;
    includeArchived?: boolean;
  },
  allowedBusinessIds?: string[] | null
) {
  await ensureDefaultSubscriptionPlans(db);
  const fBiz = buildSqlBusinessScopeFilter('b.id', allowedBusinessIds);
  const fSpBiz = buildSqlBusinessScopeFilter('sp.business_id', allowedBusinessIds);
  const fSiBiz = buildSqlBusinessScopeFilter('si.business_id', allowedBusinessIds);
  const fPayBiz = buildSqlBusinessScopeFilter('p.business_id', allowedBusinessIds);
  const fLogBiz = buildSqlBusinessScopeFilter('business_id', allowedBusinessIds);

  // Ensure every registered business has a subscription record
  const uninitBiz = (await db
    .prepare(
      `SELECT b.id FROM businesses b
       WHERE NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.business_id = b.id) ${fBiz.clause}`
    )
    .all(...fBiz.args)) as Array<{ id: string }>;
  for (const b of uninitBiz) {
    await ensureBusinessSubscriptionInitialized(db, b.id);
  }

  const businessesRows = (await db
    .prepare(
      `SELECT b.id, b.slug, b.name, b.category, b.currency, b.timezone, b.status AS business_status, b.suspension_reason, b.created_at,
              b.trial_eligible, b.trial_started_at, b.trial_ends_at, b.trial_consumed_at, b.trial_converted_at,
              b.trial_review_status, b.trial_review_reason,
              bp.email AS business_email, bp.phone AS business_phone,
              s.id AS subscription_id, s.plan_code, s.plan_name, s.status AS subscription_status,
              s.is_trial, s.trial_duration_days, s.annual_price, s.max_staff, s.max_branches, s.starts_at, s.expires_at, s.grace_ends_at,
              l.id AS licence_id, l.licence_number, l.status AS licence_status,
              tc.review_status AS trial_claim_review_status, tc.review_notes AS trial_claim_notes, tc.claimed_at AS trial_claimed_at,
              (
                (SELECT COUNT(*) FROM employees e
                 LEFT JOIN users u ON u.id = e.user_id
                 WHERE e.business_id = b.id
                   AND e.status = 'active'
                   AND NOT (
                     b.owner_user_id IS NOT NULL
                     AND e.user_id = b.owner_user_id
                     AND e.role = 'ceo'
                     AND COALESCE(u.portal_type, '') = 'ceo'
                   ))
                + (SELECT COUNT(*) FROM riders r
                   WHERE r.business_id = b.id
                     AND r.rider_type = 'business_owned'
                     AND r.account_status = 'active'
                     AND (r.user_id IS NULL OR NOT EXISTS (SELECT 1 FROM employees e2 WHERE e2.business_id = r.business_id AND e2.user_id = r.user_id)))
              ) AS staff_count,
              (SELECT COUNT(*) FROM branches br WHERE br.business_id = b.id AND br.status IN ('active', 'temporarily_closed')) AS branch_count,
              (SELECT COALESCE(SUM(sp.amount), 0) FROM subscription_payments sp WHERE sp.business_id = b.id AND sp.status = 'paid') AS total_paid_subscription
       FROM businesses b
       LEFT JOIN business_profiles bp ON bp.business_id = b.id
       LEFT JOIN subscriptions s ON s.id = (SELECT s2.id FROM subscriptions s2 WHERE s2.business_id = b.id ORDER BY s2.created_at DESC LIMIT 1)
       LEFT JOIN licences l ON l.business_id = b.id
       LEFT JOIN trial_claims tc ON tc.business_id = b.id
       WHERE 1 = 1 ${fBiz.clause}
       ORDER BY b.created_at DESC`
    )
    .all(...fBiz.args)) as Array<Record<string, unknown>>;

  const nowMs = Date.now();
  const in30DaysMs = nowMs + 30 * 86_400_000;
  const in3DaysMs = nowMs + 3 * 86_400_000;

  let totalBusinesses = 0;
  let activeSubscriptions = 0;
  let expiredSubscriptions = 0;
  let suspendedBusinesses = 0;
  let pendingVerificationCount = 0;
  let approachingExpiryCount = 0;
  let activeTrials = 0;
  let expiringTrials = 0;
  let expiredTrials = 0;
  let flaggedTrialClaims = 0;
  let convertedTrialsCount = 0;
  let totalClaimedTrials = 0;

  const pendingPaymentsBizSet = new Set(
    (
      (await db
        .prepare(
          `SELECT DISTINCT business_id FROM subscription_payments sp WHERE status = 'pending_verification' ${fSpBiz.clause}
           UNION
           SELECT DISTINCT business_id FROM subscription_invoices si WHERE status = 'pending_verification' ${fSiBiz.clause}`
        )
        .all(...fSpBiz.args, ...fSiBiz.args)) as Array<{ business_id: string }>
    ).map((r) => r.business_id)
  );

  for (const b of businessesRows) {
    const subStatus = String(b.subscription_status || '');
    const bizStatus = String(b.business_status || '');
    if (bizStatus === 'archived') continue;
    totalBusinesses += 1;
    const isTrial = Number(b.is_trial || 0) === 1;
    const reviewStatus = String(b.trial_claim_review_status || b.trial_review_status || 'none');
    const converted = Boolean(b.trial_converted_at);
    const claimedTrial = Boolean(b.trial_consumed_at) || isTrial;
    const timing = formatRemainingTrialTime(b.expires_at ? String(b.expires_at) : null);
    b.trial_remaining_label = isTrial ? timing.remainingLabel : null;
    b.trial_remaining_hours = isTrial ? Math.round(timing.remainingMs / 3_600_000) : null;

    if (subStatus === 'active' || subStatus === 'expiring_soon') activeSubscriptions += 1;
    if (subStatus === 'expired') expiredSubscriptions += 1;
    if (subStatus === 'suspended' || bizStatus === 'suspended') suspendedBusinesses += 1;
    if (subStatus === 'pending_payment' || pendingPaymentsBizSet.has(String(b.id))) {
      pendingVerificationCount += 1;
    }
    if (b.expires_at) {
      const expMs = new Date(String(b.expires_at)).getTime();
      if (expMs > nowMs && expMs <= in30DaysMs) approachingExpiryCount += 1;
      if (isTrial && ['active', 'expiring_soon'].includes(subStatus) && expMs > nowMs && expMs <= in3DaysMs) {
        expiringTrials += 1;
      }
    }
    if (isTrial && ['active', 'expiring_soon'].includes(subStatus)) activeTrials += 1;
    if (isTrial && subStatus === 'expired') expiredTrials += 1;
    if (reviewStatus === 'flagged_duplicate') flaggedTrialClaims += 1;
    if (claimedTrial) totalClaimedTrials += 1;
    if (converted) convertedTrialsCount += 1;
  }
  const trialConversionRatePct =
    totalClaimedTrials > 0 ? Math.round((convertedTrialsCount / totalClaimedTrials) * 1000) / 10 : 0;

  // Revenue Analytics (strictly from verified subscription_payments — NEVER hotel customer payments!)
  const paymentWhere: string[] = ['1=1'];
  const paymentArgs: unknown[] = [];
  if (fSpBiz.clause) {
    paymentWhere.push(fSpBiz.clause.replace(/^\s*AND\s+/, ''));
    paymentArgs.push(...fSpBiz.args);
  }
  if (filters?.dateFrom) {
    paymentWhere.push('sp.created_at >= ?');
    paymentArgs.push(filters.dateFrom);
  }
  if (filters?.dateTo) {
    paymentWhere.push('sp.created_at <= ?');
    paymentArgs.push(`${filters.dateTo}T23:59:59.999Z`);
  }
  if (filters?.paymentMethod) {
    paymentWhere.push('sp.provider = ?');
    paymentArgs.push(filters.paymentMethod);
  }

  const [aggRows, currencyRows, planRows, monthRows, annualRows, allSubPayments] = await Promise.all([
    db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN sp.status IN ('paid', 'refunded') THEN sp.amount ELSE 0 END), 0) AS gross_revenue,
           COALESCE(SUM(COALESCE(
             (SELECT SUM(ABS(l.amount)) FROM platform_subscription_ledger l WHERE l.payment_id = sp.id AND l.entry_type = 'refund'),
             CASE WHEN sp.status = 'refunded' THEN sp.amount ELSE 0 END
           )), 0) AS refunded_amount,
           SUM(CASE WHEN sp.status = 'failed' THEN 1 ELSE 0 END) AS failed_payments_count,
           SUM(CASE WHEN sp.status = 'pending_verification' THEN 1 ELSE 0 END) AS pending_transfers_count,
           COALESCE(SUM(CASE WHEN sp.status IN ('paid', 'refunded') AND si.billing_action = 'renewal' THEN sp.amount ELSE 0 END), 0) AS renewal_revenue,
           COALESCE(SUM(CASE WHEN sp.status IN ('paid', 'refunded') AND COALESCE(si.billing_action, 'initial') != 'renewal' THEN sp.amount ELSE 0 END), 0) AS new_sub_revenue
         FROM subscription_payments sp
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE COALESCE(NULLIF(UPPER(sp.currency), ''), 'NGN') = 'NGN' AND ${paymentWhere.join(' AND ')}`
      )
      .get(...paymentArgs) as Promise<Record<string, unknown> | undefined>,
    db
      .prepare(
        `SELECT
           COALESCE(NULLIF(UPPER(sp.currency), ''), 'NGN') AS currency,
           COALESCE(SUM(CASE WHEN sp.status IN ('paid', 'refunded') THEN sp.amount ELSE 0 END), 0) AS gross_revenue,
           COALESCE(SUM(COALESCE(
             (SELECT SUM(ABS(l.amount)) FROM platform_subscription_ledger l WHERE l.payment_id = sp.id AND l.entry_type = 'refund'),
             CASE WHEN sp.status = 'refunded' THEN sp.amount ELSE 0 END
           )), 0) AS refunded_amount,
           COALESCE(SUM(CASE WHEN sp.status IN ('paid', 'refunded') AND si.billing_action = 'renewal' THEN sp.amount ELSE 0 END), 0) AS renewal_revenue,
           COALESCE(SUM(CASE WHEN sp.status IN ('paid', 'refunded') AND COALESCE(si.billing_action, 'initial') != 'renewal' THEN sp.amount ELSE 0 END), 0) AS new_sub_revenue
         FROM subscription_payments sp
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE ${paymentWhere.join(' AND ')}
         GROUP BY COALESCE(NULLIF(UPPER(sp.currency), ''), 'NGN')
         ORDER BY currency ASC`
      )
      .all(...paymentArgs) as Promise<Array<Record<string, unknown>>>,
    db
      .prepare(
        `SELECT si.plan_name AS label, COALESCE(SUM(sp.amount), 0) AS amount
         FROM subscription_payments sp
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE sp.status = 'paid' AND COALESCE(NULLIF(UPPER(sp.currency), ''), 'NGN') = 'NGN' AND ${paymentWhere.join(' AND ')}
         GROUP BY si.plan_name
         ORDER BY amount DESC`
      )
      .all(...paymentArgs) as Promise<Array<{ label: string; amount: number }>>,
    db
      .prepare(
        `SELECT SUBSTR(CAST(sp.created_at AS TEXT), 1, 7) AS label, COALESCE(SUM(sp.amount), 0) AS amount
         FROM subscription_payments sp
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE sp.status = 'paid' AND COALESCE(NULLIF(UPPER(sp.currency), ''), 'NGN') = 'NGN' AND ${paymentWhere.join(' AND ')}
         GROUP BY SUBSTR(CAST(sp.created_at AS TEXT), 1, 7)
         ORDER BY label ASC`
      )
      .all(...paymentArgs) as Promise<Array<{ label: string; amount: number }>>,
    db
      .prepare(
        `SELECT SUBSTR(CAST(sp.created_at AS TEXT), 1, 4) AS label, COALESCE(SUM(sp.amount), 0) AS amount
         FROM subscription_payments sp
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE sp.status = 'paid' AND COALESCE(NULLIF(UPPER(sp.currency), ''), 'NGN') = 'NGN' AND ${paymentWhere.join(' AND ')}
         GROUP BY SUBSTR(CAST(sp.created_at AS TEXT), 1, 4)
         ORDER BY label ASC`
      )
      .all(...paymentArgs) as Promise<Array<{ label: string; amount: number }>>,
    db
      .prepare(
        `SELECT sp.*, b.name AS business_name, si.invoice_number, si.plan_name, si.billing_action
         FROM subscription_payments sp
         JOIN businesses b ON b.id = sp.business_id
         JOIN subscription_invoices si ON si.id = sp.invoice_id
         WHERE ${paymentWhere.join(' AND ')}
         ORDER BY sp.created_at DESC LIMIT 200`
      )
      .all(...paymentArgs) as Promise<Array<Record<string, unknown>>>,
  ]);

  const failedCountRows = (await db
    .prepare(
      `SELECT
         SUM(CASE WHEN sp.status = 'failed' THEN 1 ELSE 0 END) AS failed_payments_count,
         SUM(CASE WHEN sp.status = 'pending_verification' THEN 1 ELSE 0 END) AS pending_transfers_count
       FROM subscription_payments sp
       JOIN subscription_invoices si ON si.id = sp.invoice_id
       WHERE ${paymentWhere.join(' AND ')}`
    )
    .get(...paymentArgs)) as Record<string, unknown> | undefined;

  const grossRevenue = Number(aggRows?.gross_revenue || 0);
  const refundedAmount = Number(aggRows?.refunded_amount || 0);
  const failedPaymentsCount = Number(failedCountRows?.failed_payments_count || 0);
  const pendingTransfersCount = Number(failedCountRows?.pending_transfers_count || 0);
  const newSubscriptionRevenue = Number(aggRows?.new_sub_revenue || 0);
  const renewalRevenue = Number(aggRows?.renewal_revenue || 0);
  const revenueByCurrency = currencyRows.map((c) => {
    const gross = Number(c.gross_revenue || 0);
    const refunded = Number(c.refunded_amount || 0);
    return {
      currency: String(c.currency || 'NGN'),
      grossRevenue: gross,
      refundedAmount: refunded,
      netRevenue: Math.max(0, gross - refunded),
      newSubscriptionRevenue: Number(c.new_sub_revenue || 0),
      renewalRevenue: Number(c.renewal_revenue || 0),
    };
  });
  const revenueByPlanMap = new Map<string, number>(planRows.map((r) => [String(r.label || 'Unknown'), Number(r.amount || 0)]));
  const monthlyRevenueMap = new Map<string, number>(monthRows.map((r) => [String(r.label || ''), Number(r.amount || 0)]));
  const annualRevenueMap = new Map<string, number>(annualRows.map((r) => [String(r.label || ''), Number(r.amount || 0)]));

  const outstandingInvoices = (await db
    .prepare(
      `SELECT si.*, b.name AS business_name
       FROM subscription_invoices si
       JOIN businesses b ON b.id = si.business_id
       WHERE si.status IN ('unpaid', 'pending_verification') ${fSiBiz.clause}
       ORDER BY si.created_at DESC LIMIT 50`
    )
    .all(...fSiBiz.args)) as Array<Record<string, unknown>>;

  const search = (filters?.search || '').trim().toLowerCase();
  const archivedBusinessesCount = businessesRows.filter(
    (b) => String(b.business_status || '') === 'archived'
  ).length;

  const filteredBusinesses = businessesRows.filter((b) => {
    const isArchived = String(b.business_status || '') === 'archived';
    if (filters?.status === 'archived') {
      if (!isArchived) return false;
    } else if (!filters?.includeArchived && isArchived) {
      return false;
    }
    if (filters?.plan && String(b.plan_code) !== filters.plan) return false;
    if (filters?.status) {
      const st = filters.status;
      if (st === 'archived') {
        // Archived businesses already isolated above
      } else if (st === 'trial_active') {
        if (Number(b.is_trial || 0) !== 1 || !['active', 'expiring_soon'].includes(String(b.subscription_status))) return false;
      } else if (st === 'trial_expired') {
        if (Number(b.is_trial || 0) !== 1 || String(b.subscription_status) !== 'expired') return false;
      } else if (st === 'trial_flagged') {
        if (String(b.trial_claim_review_status || b.trial_review_status || '') !== 'flagged_duplicate') return false;
      } else if (st === 'trial_converted') {
        if (!b.trial_converted_at) return false;
      } else if (String(b.subscription_status) !== st) {
        return false;
      }
    }
    if (filters?.dateFrom && String(b.created_at) < filters.dateFrom) return false;
    if (filters?.dateTo && String(b.created_at) > `${filters.dateTo}T23:59:59.999Z`) return false;
    if (search) {
      const hay = [
        b.name,
        b.business_email,
        b.business_phone,
        b.licence_number,
        b.slug,
      ]
        .map((v) => String(v || '').toLowerCase())
        .join(' ');
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  const [plans, promos, auditLogs, platformBank] = await Promise.all([
    listSubscriptionPlans(db, { includeArchived: true, includeInactive: true }),
    db.prepare(`SELECT * FROM promotional_offers ORDER BY created_at DESC`).all(),
    allowedBusinessIds && allowedBusinessIds.length > 0
      ? db
          .prepare(
            `SELECT * FROM audit_logs
             WHERE 1 = 1 ${fLogBiz.clause}
             ORDER BY created_at DESC LIMIT 100`
          )
          .all(...fLogBiz.args)
      : db
          .prepare(
            `SELECT * FROM audit_logs
             WHERE action LIKE 'subscription%' OR action LIKE 'licence%' OR action LIKE 'platform%' OR action LIKE 'plan%' OR business_id IS NULL
             ORDER BY created_at DESC LIMIT 100`
          )
          .all(),
    getPlatformBankConfig(db),
  ]);

  // Aggregate business customer transaction statistics for platform visibility ONLY.
  // CRITICAL OWNERSHIP RULE: Business sales belong 100% to the respective hotels/restaurants,
  // settle directly into their own accounts, and are NEVER combined into GNV subscription revenue.
  const [aggBizVol, aggBizVolByCurrency] = await Promise.all([
    db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN p.payment_type IN ('payment','deposit') AND p.status = 'completed' THEN p.amount ELSE 0 END), 0) AS total_business_customer_sales,
           COALESCE(SUM(CASE WHEN p.payment_type IN ('refund','reversal') AND p.status = 'completed' THEN p.amount ELSE 0 END), 0) AS total_business_refunds,
           COALESCE(SUM(CASE WHEN p.payment_type IN ('payment','deposit') AND p.status = 'completed' AND p.reservation_id IS NOT NULL THEN p.amount ELSE 0 END), 0) AS accommodation_volume,
           COALESCE(SUM(CASE WHEN p.payment_type IN ('payment','deposit') AND p.status = 'completed' AND p.reservation_id IS NULL THEN p.amount ELSE 0 END), 0) AS orders_and_services_volume,
           COALESCE(SUM(CASE WHEN p.payment_type IN ('payment','deposit') AND p.status = 'completed' AND p.payment_method = 'paystack' THEN p.amount ELSE 0 END), 0) AS paystack_business_volume,
           COALESCE(SUM(CASE WHEN p.payment_type IN ('payment','deposit') AND p.status = 'completed' AND p.payment_method IN ('bank_transfer','virtual_account','pos_card','cash') THEN p.amount ELSE 0 END), 0) AS direct_bank_pos_cash_volume,
           COUNT(DISTINCT CASE WHEN p.payment_type IN ('payment','deposit') AND p.status = 'completed' THEN p.business_id END) AS transacting_businesses_count,
           COUNT(CASE WHEN p.payment_type IN ('payment','deposit') AND p.status = 'completed' THEN 1 END) AS completed_transactions_count
         FROM payments p
         JOIN businesses b ON b.id = p.business_id
         WHERE COALESCE(NULLIF(UPPER(b.currency), ''), 'NGN') = 'NGN' ${fPayBiz.clause}`
      )
      .get(...fPayBiz.args) as Promise<Record<string, number>>,
    db
      .prepare(
        `SELECT
           COALESCE(NULLIF(UPPER(b.currency), ''), 'NGN') AS currency,
           COALESCE(SUM(CASE WHEN p.payment_type IN ('payment','deposit') AND p.status = 'completed' THEN p.amount ELSE 0 END), 0) AS total_sales,
           COALESCE(SUM(CASE WHEN p.payment_type IN ('refund','reversal') AND p.status = 'completed' THEN p.amount ELSE 0 END), 0) AS total_refunds,
           COUNT(CASE WHEN p.payment_type IN ('payment','deposit') AND p.status = 'completed' THEN 1 END) AS tx_count
         FROM payments p
         JOIN businesses b ON b.id = p.business_id
         WHERE 1 = 1 ${fPayBiz.clause}
         GROUP BY COALESCE(NULLIF(UPPER(b.currency), ''), 'NGN')`
      )
      .all(...fPayBiz.args) as Promise<Array<Record<string, unknown>>>,
  ]);

  const businessOwnedVolume = {
    ownership: 'BUSINESS_OWNED_DIRECT_SETTLEMENT' as const,
    gnvRevenueShare: 0,
    primaryCurrency: 'NGN',
    totalBusinessCustomerSales: Number(aggBizVol.total_business_customer_sales || 0),
    totalBusinessRefunds: Number(aggBizVol.total_business_refunds || 0),
    accommodationVolume: Number(aggBizVol.accommodation_volume || 0),
    ordersAndServicesVolume: Number(aggBizVol.orders_and_services_volume || 0),
    paystackBusinessVolume: Number(aggBizVol.paystack_business_volume || 0),
    directBankPosCashVolume: Number(aggBizVol.direct_bank_pos_cash_volume || 0),
    transactingBusinessesCount: Number(aggBizVol.transacting_businesses_count || 0),
    completedTransactionsCount: Number(aggBizVol.completed_transactions_count || 0),
    volumeByCurrency: aggBizVolByCurrency.map((r) => ({
      currency: String(r.currency || 'NGN'),
      totalSales: Number(r.total_sales || 0),
      totalRefunds: Number(r.total_refunds || 0),
      txCount: Number(r.tx_count || 0),
    })),
  };

  return {
    kpis: {
      totalBusinesses,
      archivedBusinesses: archivedBusinessesCount,
      activeSubscriptions,
      expiredSubscriptions,
      suspendedBusinesses,
      pendingVerificationCount,
      approachingExpiryCount,
      primaryCurrency: 'NGN',
      grossRevenue,
      refundedAmount,
      netRevenue: Math.max(0, grossRevenue - refundedAmount),
      newSubscriptionRevenue,
      renewalRevenue,
      revenueByCurrency,
      pendingTransfersCount,
      failedPaymentsCount,
      outstandingInvoicesCount: outstandingInvoices.length,
      activeTrials,
      expiringTrials,
      expiredTrials,
      flaggedTrialClaims,
      convertedTrialsCount,
      trialConversionRatePct,
    },
    businessOwnedVolume,
    revenueByPlan: Array.from(revenueByPlanMap.entries()).map(([planName, total]) => ({ planName, total })),
    monthlyRevenue: Array.from(monthlyRevenueMap.entries()).map(([month, total]) => ({ month, total })),
    annualRevenue: Array.from(annualRevenueMap.entries()).map(([year, total]) => ({ year, total })),
    businesses: filteredBusinesses,
    payments: allSubPayments,
    pendingTransfers: allSubPayments.filter((p) => String(p.status) === 'pending_verification'),
    outstandingInvoices,
    plans,
    promos,
    auditLogs,
    platformBank,
    platformGateways: await getPlatformGatewayPublicStatus(db),
    productionReadiness: evaluateProductionReadiness(),
  };
}

export async function getSuperAdminBusinessDetail(db: DbClient, businessId: string) {
  await ensureBusinessSubscriptionInitialized(db, businessId);
  const business = (await db
    .prepare(
      `SELECT b.*, bp.logo_url, bp.description, bp.phone, bp.email, bp.website, bp.operating_hours
       FROM businesses b LEFT JOIN business_profiles bp ON bp.business_id = b.id
       WHERE b.id = ?`
    )
    .get(businessId)) as Record<string, unknown> | undefined;
  if (!business) throw new DomainError('Business not found', 404);

  const [subscription, licence, branches, staff, invoices, payments, notifications] = await Promise.all([
    db.prepare(`SELECT * FROM subscriptions WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`).get(businessId) as Promise<Record<string, unknown> | undefined>,
    db.prepare(`SELECT * FROM licences WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`).get(businessId) as Promise<Record<string, unknown> | undefined>,
    db.prepare(`SELECT id, name, code, city, state, is_primary, is_active, status, closed_reason, manager_user_id FROM branches WHERE business_id = ?`).all(businessId),
    db
      .prepare(
        `SELECT e.id, u.full_name, u.email, e.role, e.status, e.employee_code
         FROM employees e JOIN users u ON u.id = e.user_id
         WHERE e.business_id = ? ORDER BY e.hired_at DESC`
      )
      .all(businessId),
    db.prepare(`SELECT * FROM subscription_invoices WHERE business_id = ? ORDER BY created_at DESC`).all(businessId),
    db.prepare(`SELECT * FROM subscription_payments WHERE business_id = ? ORDER BY created_at DESC`).all(businessId),
    db.prepare(`SELECT * FROM subscription_notifications WHERE business_id = ? ORDER BY created_at DESC LIMIT 30`).all(businessId),
  ]);

  return {
    business,
    subscription: subscription
      ? { ...subscription, features: safeJsonParse<string[]>(subscription.features_json, []) }
      : null,
    licence,
    branches,
    staff,
    invoices,
    payments,
    notifications,
  };
}

export async function adminPerformBusinessAction(
  db: DbClient,
  params: {
    businessId: string;
    action: 'activate' | 'suspend' | 'reactivate' | 'extend' | 'change_plan' | 'cancel' | 'extend_trial' | 'review_trial';
    planCodeOrId?: string;
    extendDays?: number;
    reviewDecision?: 'approve' | 'reject';
    reason: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const reason = params.reason.trim();
  if (!reason) {
    throw new DomainError('A recorded administrative reason is required for this action.', 400);
  }

  await ensureBusinessSubscriptionInitialized(db, params.businessId);
  const now = new Date();
  const nowStr = now.toISOString();

  const deferredNotice = await runAdminTx(db, params.actorUserId, async (tx) => {
    let pendingNotice: DeferredSubscriptionNotice | null = null;
    const sub = (await tx
      .prepare(`SELECT * FROM subscriptions WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(params.businessId)) as Record<string, unknown>;
    const subId = String(sub.id);
    const prevStatus = String(sub.status);

    if (params.action === 'suspend') {
      await tx
        .prepare(
          `UPDATE subscriptions SET status = 'suspended', suspended_at = ?, suspension_reason = ?, updated_at = ? WHERE id = ?`
        )
        .run(nowStr, reason, nowStr, subId);
      await tx
        .prepare(
          `UPDATE businesses
           SET status = 'suspended', suspension_reason = ?, admin_status_locked = 1,
               admin_status_reason = ?, admin_status_updated_by = ?, admin_status_updated_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(reason, reason, params.actorUserId ?? null, nowStr, nowStr, params.businessId);
      await tx
        .prepare(`UPDATE licences SET status = 'suspended', notes = ?, updated_at = ? WHERE subscription_id = ?`)
        .run(reason, nowStr, subId);

      pendingNotice = await dispatchSubscriptionNotification(tx, {
        businessId: params.businessId,
        subscriptionId: subId,
        milestone: 'suspended',
        title: `GNV Subscription Suspended`,
        message: `Your GNV Hospitality Management subscription has been suspended: ${reason}. Please contact GNV Support.`,
        deferExternalDispatch: true,
      });
    } else if (params.action === 'cancel') {
      await tx
        .prepare(
          `UPDATE subscriptions SET status = 'cancelled', cancelled_at = ?, cancellation_reason = ?, updated_at = ? WHERE id = ?`
        )
        .run(nowStr, reason, nowStr, subId);
      await tx
        .prepare(`UPDATE licences SET status = 'cancelled', notes = ?, updated_at = ? WHERE subscription_id = ?`)
        .run(reason, nowStr, subId);
    } else if (params.action === 'activate' || params.action === 'reactivate') {
      const existingExp = sub.expires_at ? new Date(String(sub.expires_at)) : null;
      const newExpiresAt =
        existingExp && existingExp.getTime() > now.getTime()
          ? existingExp.toISOString()
          : addCalendarYears(now, 1).toISOString();
      const graceEndsAt = addDays(newExpiresAt, Number(sub.grace_period_days || 7)).toISOString();

      await tx
        .prepare(
          `UPDATE subscriptions
           SET status = 'active', is_trial = 0, starts_at = COALESCE(starts_at, ?), expires_at = ?,
               grace_ends_at = ?, suspended_at = NULL, suspension_reason = '', cancelled_at = NULL,
               cancellation_reason = '', last_reminder_stage = '', updated_at = ?
           WHERE id = ?`
        )
        .run(nowStr, newExpiresAt, graceEndsAt, nowStr, subId);
      await tx
        .prepare(
          `UPDATE businesses
           SET status = CASE WHEN status = 'archived' THEN 'archived' ELSE 'active' END,
               suspension_reason = CASE WHEN status = 'archived' THEN suspension_reason ELSE '' END,
               admin_status_locked = CASE WHEN status = 'archived' THEN admin_status_locked ELSE 0 END,
               admin_status_reason = CASE WHEN status = 'archived' THEN admin_status_reason ELSE '' END,
               admin_status_updated_by = ?,
               admin_status_updated_at = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(params.actorUserId ?? null, nowStr, nowStr, params.businessId);
      await issueOrUpdateLicenceForSubscription(tx, {
        businessId: params.businessId,
        subscriptionId: subId,
        planName: String(sub.plan_name),
        expiresAt: newExpiresAt,
        status: 'active',
        authorizedStaff: Number(sub.max_staff || 3),
        authorizedBranches: Number(sub.max_branches || 1),
        features: safeJsonParse<string[]>(sub.features_json, []),
        issuedByUserId: params.actorUserId,
        notes: `${params.action}: ${reason}`,
      });

      pendingNotice = await dispatchSubscriptionNotification(tx, {
        businessId: params.businessId,
        subscriptionId: subId,
        milestone: 'reactivated',
        title: `GNV Subscription Active`,
        message: `Your GNV Hospitality Management subscription and licence are active until ${newExpiresAt.slice(0, 10)}. Note: ${reason}`,
        deferExternalDispatch: true,
      });
    } else if (params.action === 'extend') {
      const days = Math.max(1, Math.min(730, Number(params.extendDays || 30)));
      const base =
        sub.expires_at && new Date(String(sub.expires_at)).getTime() > now.getTime()
          ? new Date(String(sub.expires_at))
          : now;
      const newExpiresAt = addDays(base, days).toISOString();
      const graceEndsAt = addDays(newExpiresAt, Number(sub.grace_period_days || 7)).toISOString();

      const currentBiz = (await tx
        .prepare(`SELECT status, admin_status_locked FROM businesses WHERE id = ? LIMIT 1`)
        .get(params.businessId)) as { status: string; admin_status_locked?: number } | undefined;
      const isBusinessLockedOut =
        Boolean(currentBiz?.admin_status_locked) ||
        ['restricted', 'suspended', 'deactivated', 'archived'].includes(String(currentBiz?.status || ''));

      await tx
        .prepare(
          `UPDATE subscriptions
           SET status = CASE WHEN ? = 1 THEN status ELSE 'active' END,
               expires_at = ?, grace_ends_at = ?, last_reminder_stage = '', updated_at = ?
           WHERE id = ?`
        )
        .run(isBusinessLockedOut ? 1 : 0, newExpiresAt, graceEndsAt, nowStr, subId);
      await tx
        .prepare(
          `UPDATE businesses
           SET status = CASE
                 WHEN COALESCE(admin_status_locked, 0) = 0 AND status NOT IN ('restricted', 'suspended', 'deactivated', 'archived') THEN 'active'
                 ELSE status
               END,
               suspension_reason = CASE
                 WHEN COALESCE(admin_status_locked, 0) = 0 AND status NOT IN ('restricted', 'suspended', 'deactivated', 'archived') THEN ''
                 ELSE suspension_reason
               END,
               updated_at = ?
           WHERE id = ?`
        )
        .run(nowStr, params.businessId);
      await issueOrUpdateLicenceForSubscription(tx, {
        businessId: params.businessId,
        subscriptionId: subId,
        planName: String(sub.plan_name),
        expiresAt: newExpiresAt,
        status: isBusinessLockedOut
          ? String(currentBiz?.status || '') === 'suspended'
            ? 'suspended'
            : 'cancelled'
          : 'active',
        authorizedStaff: Number(sub.max_staff || 3),
        authorizedBranches: Number(sub.max_branches || 1),
        features: safeJsonParse<string[]>(sub.features_json, []),
        issuedByUserId: params.actorUserId,
        notes: `Manual extension +${days}d: ${reason}`,
      });
    } else if (params.action === 'change_plan') {
      if (!params.planCodeOrId) throw new DomainError('Target plan is required', 400);
      const newPlan = await getSubscriptionPlanByCodeOrId(tx, params.planCodeOrId);
      if (!newPlan) throw new DomainError('Subscription plan not found', 404);

      const newExpiresAt = sub.expires_at ? String(sub.expires_at) : addCalendarYears(now, 1).toISOString();
      const licStatus = (['active', 'expiring_soon', 'grace_period', 'expired', 'suspended', 'cancelled'].includes(prevStatus)
        ? prevStatus
        : 'active') as LicenceStatus;

      await tx
        .prepare(
          `UPDATE subscriptions
           SET plan_id = ?, plan_code = ?, plan_name = ?, annual_price = ?, currency = ?,
               max_staff = ?, max_branches = ?, features_json = ?, expires_at = COALESCE(expires_at, ?), updated_at = ?
           WHERE id = ?`
        )
        .run(
          newPlan.id,
          newPlan.code,
          newPlan.name,
          newPlan.effectiveAnnualPrice,
          newPlan.currency,
          newPlan.maxStaff,
          newPlan.maxBranches,
          JSON.stringify(newPlan.features),
          newExpiresAt,
          nowStr,
          subId
        );

      await issueOrUpdateLicenceForSubscription(tx, {
        businessId: params.businessId,
        subscriptionId: subId,
        planName: newPlan.name,
        expiresAt: newExpiresAt,
        status: licStatus,
        authorizedStaff: newPlan.maxStaff,
        authorizedBranches: newPlan.maxBranches,
        features: newPlan.features,
        issuedByUserId: params.actorUserId,
        notes: `Plan changed to ${newPlan.name}: ${reason}`,
      });
    } else if (params.action === 'extend_trial') {
      if (Number(sub.is_trial || 0) !== 1) {
        throw new DomainError('Only active or expired free trial subscriptions can be extended as a trial.', 400);
      }
      const days = Math.max(1, Math.min(30, Number(params.extendDays || TRIAL_DURATION_DAYS)));
      const base =
        sub.expires_at && new Date(String(sub.expires_at)).getTime() > now.getTime()
          ? new Date(String(sub.expires_at))
          : now;
      const newExpiresAt = addDays(base, days).toISOString();

      const currentBiz = (await tx
        .prepare(`SELECT status, admin_status_locked FROM businesses WHERE id = ? LIMIT 1`)
        .get(params.businessId)) as { status: string; admin_status_locked?: number } | undefined;
      const isBusinessLockedOut =
        Boolean(currentBiz?.admin_status_locked) ||
        ['suspended', 'restricted', 'deactivated', 'archived'].includes(String(currentBiz?.status || ''));

      await tx
        .prepare(
          `UPDATE subscriptions
           SET status = CASE WHEN ? = 1 THEN status ELSE 'active' END,
               trial_ends_at = ?, expires_at = ?, grace_period_days = 0, grace_ends_at = ?,
               last_reminder_stage = '', updated_at = ?
           WHERE id = ?`
        )
        .run(isBusinessLockedOut ? 1 : 0, newExpiresAt, newExpiresAt, newExpiresAt, nowStr, subId);
      await tx
        .prepare(
          `UPDATE businesses
           SET status = CASE
                 WHEN COALESCE(admin_status_locked, 0) = 0 AND status NOT IN ('suspended', 'restricted', 'deactivated', 'archived') THEN 'active'
                 ELSE status
               END,
               suspension_reason = CASE
                 WHEN COALESCE(admin_status_locked, 0) = 0 AND status NOT IN ('suspended', 'restricted', 'deactivated', 'archived') THEN ''
                 ELSE suspension_reason
               END,
               trial_ends_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(newExpiresAt, nowStr, params.businessId);

      await issueOrUpdateLicenceForSubscription(tx, {
        businessId: params.businessId,
        subscriptionId: subId,
        planName: String(sub.plan_name),
        expiresAt: newExpiresAt,
        status: isBusinessLockedOut
          ? String(currentBiz?.status || '') === 'suspended'
            ? 'suspended'
            : 'cancelled'
          : 'active',
        authorizedStaff: Number(sub.max_staff || 30),
        authorizedBranches: Number(sub.max_branches || 5),
        features: safeJsonParse<string[]>(sub.features_json, []),
        issuedByUserId: params.actorUserId,
        notes: `Super Admin trial extension +${days}d: ${reason}`,
      });

      pendingNotice = await dispatchSubscriptionNotification(tx, {
        businessId: params.businessId,
        subscriptionId: subId,
        milestone: 'reactivated',
        title: `7-Day Trial Extended (+${days} Days)`,
        message: `GNV Worldwide extended your trial period until ${newExpiresAt.slice(0, 10)} UTC. Note: ${reason}`,
        deferExternalDispatch: true,
      });
    } else if (params.action === 'review_trial') {
      const decision = params.reviewDecision === 'reject' ? 'rejected' : 'approved';
      await tx
        .prepare(
          `UPDATE businesses
           SET trial_review_status = ?, trial_review_reason = ?,
               trial_eligible = CASE WHEN ? = 'rejected' THEN 0 ELSE trial_eligible END,
               updated_at = ?
           WHERE id = ?`
        )
        .run(decision, reason, decision, nowStr, params.businessId);
      await tx
        .prepare(
          `UPDATE trial_claims
           SET review_status = ?, review_notes = ?, reviewed_by_user_id = ?, reviewed_at = ?
           WHERE business_id = ?`
        )
        .run(decision, reason, params.actorUserId, nowStr, params.businessId);

      if (decision === 'rejected' && Number(sub.is_trial || 0) === 1) {
        await tx
          .prepare(
            `UPDATE subscriptions
             SET status = 'expired', cancellation_reason = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(`Trial rejected during GNV review: ${reason}`, nowStr, subId);
        await tx
          .prepare(`UPDATE licences SET status = 'expired', notes = ?, updated_at = ? WHERE subscription_id = ?`)
          .run(`Trial rejected during GNV review: ${reason}`, nowStr, subId);
      }
    }

    await recordAuditLog(tx, {
      businessId: params.businessId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: `platform_subscription_${params.action}`,
      entityType: 'subscription',
      entityId: subId,
      previousValue: { status: prevStatus, planCode: sub.plan_code, expiresAt: sub.expires_at },
      newValue: { action: params.action, reason, planCodeOrId: params.planCodeOrId, extendDays: params.extendDays },
    });

    return pendingNotice;
  });

  if (deferredNotice) {
    await deliverDeferredSubscriptionNotice(db, deferredNotice);
  }

  return { ok: true };
}

export async function adminReviewSubscriptionTransfer(
  db: DbClient,
  params: {
    paymentId: string;
    decision: 'approve' | 'reject';
    notes: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const txOutcome = await runAdminTx(db, params.actorUserId, async (tx) => {
    const pay = (await tx
      .prepare(`SELECT * FROM subscription_payments WHERE id = ?`)
      .get(params.paymentId)) as Record<string, unknown> | undefined;
    if (!pay) throw new DomainError('Subscription payment record not found.', 404);
    if (String(pay.status) !== 'pending_verification') {
      throw new DomainError(`Transfer already processed (${pay.status}).`, 400);
    }

    const nowStr = nowIso();
    if (params.decision === 'reject') {
      await tx
        .prepare(
          `UPDATE subscription_payments
           SET status = 'rejected', rejection_reason = ?, verified_by_user_id = ?, verified_by_name = ?, verified_at = ?
           WHERE id = ?`
        )
        .run(params.notes || 'Transfer could not be matched to GNV bank statement.', params.actorUserId, params.actorName, nowStr, params.paymentId);
      await tx
        .prepare(`UPDATE subscription_invoices SET status = 'unpaid' WHERE id = ?`)
        .run(String(pay.invoice_id));

      await recordAuditLog(tx, {
        businessId: String(pay.business_id),
        actorUserId: params.actorUserId,
        actorName: params.actorName,
        action: 'subscription_bank_transfer_rejected',
        entityType: 'subscription_payment',
        entityId: params.paymentId,
        newValue: { paymentRef: pay.payment_ref, reason: params.notes },
      });

      const deferredNotice = await dispatchSubscriptionNotification(tx, {
        businessId: String(pay.business_id),
        subscriptionId: pay.subscription_id ? String(pay.subscription_id) : null,
        milestone: 'payment_failed',
        title: `GNV Bank Transfer Could Not Be Verified`,
        message: `Transfer ${pay.payment_ref} was rejected by GNV Billing: ${params.notes || 'No matching deposit found'}.`,
        deferExternalDispatch: true,
      });
      return { ok: true, status: 'rejected' as const, deferredNotice };
    }

    const res = await activateOrRenewSubscriptionFromVerifiedPayment(tx, {
      invoiceId: String(pay.invoice_id),
      paymentId: params.paymentId,
      paymentRef: String(pay.payment_ref),
      provider: 'bank_transfer',
      providerRef: `BANK-VER-${String(pay.payment_ref)}`,
      paidAmount: Number(pay.amount),
      verifiedByUserId: params.actorUserId,
      verifiedByName: `GNV Admin: ${params.actorName}`,
      deferExternalDispatch: true,
    });

    return { ok: true, status: 'paid' as const, ...res };
  });

  const { deferredNotice, ...publicOutcome } = txOutcome;
  if (deferredNotice) {
    await deliverDeferredSubscriptionNotice(db, deferredNotice);
  }
  return publicOutcome;
}

export async function adminRefundSubscriptionPayment(
  db: DbClient,
  params: {
    paymentId: string;
    reason: string;
    refundAmount?: number;
    revokeLicence?: boolean;
    executionMode?: 'gateway' | 'manual_adjustment';
    actorUserId: string;
    actorName: string;
  }
) {
  if (!params.reason.trim()) throw new DomainError('Refund reason is required.', 400);
  const outcome = await runAdminTx(db, params.actorUserId, (tx) =>
    createOrExecuteSubscriptionRefund(tx, {
      paymentId: params.paymentId,
      refundAmount: params.refundAmount,
      reason: params.reason,
      revokeLicence: params.revokeLicence,
      executeImmediately: true,
      executionMode: params.executionMode,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
    })
  );
  if (outcome && 'errorStatus' in outcome && outcome.errorStatus) {
    throw new DomainError(String(outcome.error || 'Refund execution failed'), Number(outcome.errorStatus), 'REFUND_FAILED');
  }
  return outcome;
}

export async function createPromoOffer(
  db: DbClient,
  params: {
    code: string;
    title: string;
    description?: string;
    discountType: 'percentage' | 'fixed';
    discountValue: number;
    applicablePlanCode?: string;
    maxRedemptions?: number;
    validUntil?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const cleanCode = params.code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!cleanCode || !params.title.trim() || params.discountValue <= 0) {
    throw new DomainError('Promo code, title, and positive discount value are required.', 400);
  }
  const id = newId('prm');
  await db
    .prepare(
      `INSERT INTO promotional_offers
       (id, code, title, description, discount_type, discount_value, applicable_plan_code, max_redemptions, valid_until, is_active, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
    )
    .run(
      id,
      cleanCode,
      params.title.trim(),
      String(params.description || ''),
      params.discountType,
      Number(params.discountValue),
      String(params.applicablePlanCode || '').trim(),
      Number(params.maxRedemptions || 0),
      params.validUntil || null,
      params.actorUserId
    );

  await recordAuditLog(db, {
    businessId: null,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'platform_promo_created',
    entityType: 'promotional_offer',
    entityId: id,
    newValue: { code: cleanCode, discountType: params.discountType, discountValue: params.discountValue },
  });

  return { id, code: cleanCode, ref: generateRef('PRM') };
}
