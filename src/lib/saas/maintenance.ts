import type { DbClient } from '@/lib/db/client';
import { nowIso, withTransaction } from '@/lib/db/client';
import { recordAuditLog } from '@/lib/domain/audit';
import { dispatchSubscriptionNotification } from './notifications';
import { addDays, createSubscriptionInvoice } from './subscriptions';

export interface LifecycleSweepResult {
  checked: number;
  reminders30d: number;
  reminders14d: number;
  reminders7d: number;
  movedToGrace: number;
  movedToExpired: number;
}

/**
 * Autonomous server-side lifecycle job:
 * - Sends 30d / 14d / 7d expiry notifications (idempotently via last_reminder_stage) + pre-creates renewal invoice at 30d.
 * - Transitions expired active/expiring_soon subscriptions into their configurable grace period (default 7 days).
 * - Transitions past-grace subscriptions into `expired` (restricting operations while preserving all tenant data).
 */
export async function runSubscriptionLifecycleSweep(
  db: DbClient,
  referenceDate: Date = new Date()
): Promise<LifecycleSweepResult> {
  const rows = (await db
    .prepare(
      `SELECT s.*, b.name AS business_name
       FROM subscriptions s
       JOIN businesses b ON b.id = s.business_id
       WHERE s.status IN ('active', 'expiring_soon', 'grace_period') AND s.expires_at IS NOT NULL`
    )
    .all()) as Array<Record<string, unknown>>;

  const result: LifecycleSweepResult = {
    checked: rows.length,
    reminders30d: 0,
    reminders14d: 0,
    reminders7d: 0,
    movedToGrace: 0,
    movedToExpired: 0,
  };

  const nowMs = referenceDate.getTime();
  const nowStr = referenceDate.toISOString();

  for (const sub of rows) {
    const subId = String(sub.id);
    const businessId = String(sub.business_id);
    const bizName = String(sub.business_name);
    const planName = String(sub.plan_name);
    const status = String(sub.status);
    const expiresAtStr = String(sub.expires_at);
    const expMs = new Date(expiresAtStr).getTime();
    const graceDays = Number(sub.grace_period_days ?? 7);
    const graceEndsAtStr = sub.grace_ends_at
      ? String(sub.grace_ends_at)
      : addDays(expiresAtStr, graceDays).toISOString();
    const graceMs = new Date(graceEndsAtStr).getTime();
    const lastStage = String(sub.last_reminder_stage || '');
    const daysLeft = Math.ceil((expMs - nowMs) / 86_400_000);

    // 1. Expired past grace period -> LOCKED ('expired')
    if (nowMs >= graceMs && status !== 'expired') {
      await withTransaction(async (tx) => {
        await tx
          .prepare(
            `UPDATE subscriptions SET status = 'expired', last_reminder_stage = 'expired', updated_at = ? WHERE id = ?`
          )
          .run(nowStr, subId);
        await tx
          .prepare(`UPDATE licences SET status = 'expired', updated_at = ? WHERE subscription_id = ?`)
          .run(nowStr, subId);

        await recordAuditLog(tx, {
          businessId,
          actorName: 'GNV Subscription Scheduler',
          action: 'subscription_auto_expired',
          entityType: 'subscription',
          entityId: subId,
          previousValue: { status },
          newValue: { status: 'expired', expiredAt: expiresAtStr, graceEndedAt: graceEndsAtStr },
        });

        await dispatchSubscriptionNotification(tx, {
          businessId,
          subscriptionId: subId,
          milestone: 'expired',
          title: `GNV Subscription Expired — Renewal Required`,
          message: `Your ${planName} subscription and 7-day grace period ended. Operations are restricted until renewed; all records remain safely preserved.`,
          notifyPlatformAdmins: true,
          adminTitle: `Subscription Expired: ${bizName}`,
          adminMessage: `${bizName} (${planName}) moved to EXPIRED after grace period.`,
        });
      });
      result.movedToExpired += 1;
      continue;
    }

    // 2. Past expiry date, inside grace period -> 'grace_period'
    if (nowMs >= expMs && nowMs < graceMs && status !== 'grace_period') {
      await withTransaction(async (tx) => {
        await tx
          .prepare(
            `UPDATE subscriptions SET status = 'grace_period', grace_ends_at = ?, last_reminder_stage = 'grace', updated_at = ? WHERE id = ?`
          )
          .run(graceEndsAtStr, nowStr, subId);
        await tx
          .prepare(`UPDATE licences SET status = 'grace_period', updated_at = ? WHERE subscription_id = ?`)
          .run(nowStr, subId);

        await recordAuditLog(tx, {
          businessId,
          actorName: 'GNV Subscription Scheduler',
          action: 'subscription_entered_grace_period',
          entityType: 'subscription',
          entityId: subId,
          previousValue: { status },
          newValue: { status: 'grace_period', graceEndsAt: graceEndsAtStr },
        });

        await dispatchSubscriptionNotification(tx, {
          businessId,
          subscriptionId: subId,
          milestone: 'grace_period',
          title: `Urgent: ${graceDays}-Day Grace Period Active (${bizName})`,
          message: `Your GNV ${planName} subscription expired on ${expiresAtStr.slice(0, 10)}. Renew before ${graceEndsAtStr.slice(0, 10)} to prevent operational interruption.`,
          notifyPlatformAdmins: true,
        });
      });
      result.movedToGrace += 1;
      continue;
    }

    // 3. Proactive reminders (30d, 14d, 7d) before expiry
    if (nowMs < expMs) {
      if (daysLeft <= 7 && lastStage !== '7d') {
        await withTransaction(async (tx) => {
          await tx
            .prepare(
              `UPDATE subscriptions SET status = 'expiring_soon', last_reminder_stage = '7d', updated_at = ? WHERE id = ?`
            )
            .run(nowStr, subId);
          await tx
            .prepare(`UPDATE licences SET status = 'expiring_soon', updated_at = ? WHERE subscription_id = ?`)
            .run(nowStr, subId);

          await dispatchSubscriptionNotification(tx, {
            businessId,
            subscriptionId: subId,
            milestone: 'reminder_7d',
            title: `Urgent Renewal Reminder: ${daysLeft} Day(s) Left`,
            message: `Your GNV ${planName} licence expires on ${expiresAtStr.slice(0, 10)}. Renew early to keep every remaining day added to your next annual term.`,
            notifyPlatformAdmins: true,
          });
        });
        result.reminders7d += 1;
      } else if (daysLeft <= 14 && daysLeft > 7 && lastStage !== '14d' && lastStage !== '7d') {
        await withTransaction(async (tx) => {
          await tx
            .prepare(
              `UPDATE subscriptions SET status = 'expiring_soon', last_reminder_stage = '14d', updated_at = ? WHERE id = ?`
            )
            .run(nowStr, subId);
          await tx
            .prepare(`UPDATE licences SET status = 'expiring_soon', updated_at = ? WHERE subscription_id = ?`)
            .run(nowStr, subId);

          await dispatchSubscriptionNotification(tx, {
            businessId,
            subscriptionId: subId,
            milestone: 'reminder_14d',
            title: `14-Day Renewal Notice: ${bizName}`,
            message: `Your GNV ${planName} subscription expires in ${daysLeft} days (${expiresAtStr.slice(0, 10)}). Renew at your convenience in Manager -> Subscription & Billing.`,
          });
        });
        result.reminders14d += 1;
      } else if (daysLeft <= 30 && daysLeft > 14 && !['30d', '14d', '7d'].includes(lastStage)) {
        await withTransaction(async (tx) => {
          await tx
            .prepare(
              `UPDATE subscriptions SET status = 'expiring_soon', last_reminder_stage = '30d', updated_at = ? WHERE id = ?`
            )
            .run(nowStr, subId);
          await tx
            .prepare(`UPDATE licences SET status = 'expiring_soon', updated_at = ? WHERE subscription_id = ?`)
            .run(nowStr, subId);

          // Ensure a renewal invoice is available 30 days ahead
          const openInv = await tx
            .prepare(
              `SELECT id FROM subscription_invoices WHERE business_id = ? AND billing_action = 'renewal' AND status IN ('unpaid', 'pending_verification') LIMIT 1`
            )
            .get(businessId);
          if (!openInv) {
            await createSubscriptionInvoice(tx, {
              businessId,
              planCodeOrId: String(sub.plan_id),
              billingAction: 'renewal',
            });
          }

          await dispatchSubscriptionNotification(tx, {
            businessId,
            subscriptionId: subId,
            milestone: 'reminder_30d',
            title: `30-Day Annual Renewal Invoice Ready`,
            message: `Your GNV ${planName} annual subscription renews on ${expiresAtStr.slice(0, 10)}. Your renewal invoice is now ready in Subscription & Billing.`,
            notifyPlatformAdmins: true,
          });
        });
        result.reminders30d += 1;
      }
    }
  }

  return result;
}

export async function runScheduledMaintenance(db: DbClient) {
  const lifecycle = await runSubscriptionLifecycleSweep(db);
  return { timestamp: nowIso(), lifecycle };
}
