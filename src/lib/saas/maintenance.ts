import type { DbClient } from '@/lib/db/client';
import { nowIso, withTransaction } from '@/lib/db/client';
import { recordAuditLog } from '@/lib/domain/audit';
import {
  getPlatformEmailSettings,
  runEmailCentreSweep,
  sendSubscriptionReminderEmail,
} from '@/lib/email/centre';
import { getLocalDateTimeInTimezone } from '@/lib/menu/scheduler';
import { purgeExpiredGuestIdDocuments } from '@/lib/domain/guest-registration';
import { runAutoShiftClosingSweep } from '@/lib/domain/shifts';
import {
  DeferredSubscriptionNotice,
  deliverDeferredSubscriptionNotice,
  dispatchSubscriptionNotification,
  SubscriptionMilestone,
} from './notifications';
import { addDays, createSubscriptionInvoice } from './subscriptions';

export interface LifecycleSweepResult {
  checked: number;
  reminders30d: number;
  reminders14d: number;
  reminders7d: number;
  reminders3d: number;
  reminders1d: number;
  reminders0d: number;
  remindersPostExpiry: number;
  movedToGrace: number;
  movedToExpired: number;
}

function getTimezoneCalendarDaysLeft(expiryIso: string, timezone: string, referenceDate: Date): number {
  const localNow = getLocalDateTimeInTimezone(timezone || 'Africa/Lagos', referenceDate).localDate;
  const localExp = getLocalDateTimeInTimezone(timezone || 'Africa/Lagos', new Date(expiryIso)).localDate;
  const nowDayMs = new Date(`${localNow}T00:00:00Z`).getTime();
  const expDayMs = new Date(`${localExp}T00:00:00Z`).getTime();
  return Math.round((expDayMs - nowDayMs) / 86_400_000);
}

/**
 * Autonomous server-side lifecycle job:
 * - Sends configurable pre-expiry reminders (default 30d / 14d / 7d / 3d / 1d / 0d) idempotently + pre-creates renewal invoice at 30d.
 * - Transitions expired active/expiring_soon subscriptions into their configurable grace period (default 7 days).
 * - Transitions past-grace subscriptions into `expired` & dispatches post-expiry renewal email notification.
 */
export async function runSubscriptionLifecycleSweep(
  db: DbClient,
  referenceDate: Date = new Date()
): Promise<LifecycleSweepResult> {
  const emailSettings = await getPlatformEmailSettings(db);
  const configuredIntervals = [...emailSettings.reminderIntervals].sort((a, b) => a - b); // ascending: e.g. [0, 1, 3, 7, 14, 30]

  const rows = (await db
    .prepare(
      `SELECT s.*, b.name AS business_name, b.timezone AS business_timezone
       FROM subscriptions s
       JOIN businesses b ON b.id = s.business_id
       WHERE s.status IN ('active', 'expiring_soon', 'grace_period', 'expired') AND s.expires_at IS NOT NULL`
    )
    .all()) as Array<Record<string, unknown>>;

  const result: LifecycleSweepResult = {
    checked: rows.length,
    reminders30d: 0,
    reminders14d: 0,
    reminders7d: 0,
    reminders3d: 0,
    reminders1d: 0,
    reminders0d: 0,
    remindersPostExpiry: 0,
    movedToGrace: 0,
    movedToExpired: 0,
  };

  const nowMs = referenceDate.getTime();
  const nowStr = referenceDate.toISOString();

  for (const sub of rows) {
    const subId = String(sub.id);
    const businessId = String(sub.business_id);
    const bizName = String(sub.business_name);
    const bizTz = String(sub.business_timezone || 'Africa/Lagos');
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
    const daysLeft = getTimezoneCalendarDaysLeft(expiresAtStr, bizTz, referenceDate);

    // 1. Expired past grace period -> LOCKED ('expired') + post-expiry renewal email
    if (nowMs >= graceMs) {
      if (status !== 'expired') {
        const deferredExpiredNotice = await withTransaction(async (tx) => {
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

          return dispatchSubscriptionNotification(tx, {
            businessId,
            subscriptionId: subId,
            milestone: 'expired',
            title: `GNV Subscription Expired — Renewal Required`,
            message: `Your ${planName} subscription and ${graceDays}-day grace period ended. Operations are restricted until renewed; all records remain safely preserved.`,
            notifyPlatformAdmins: true,
            adminTitle: `Subscription Expired: ${bizName}`,
            adminMessage: `${bizName} (${planName}) moved to EXPIRED after grace period.`,
            deferExternalDispatch: true,
          });
        });
        if (deferredExpiredNotice) {
          await deliverDeferredSubscriptionNotice(db, deferredExpiredNotice);
        }
        result.movedToExpired += 1;
      }

      if (emailSettings.sendPostExpiryReminder) {
        const postRes = await sendSubscriptionReminderEmail(db, {
          businessId,
          businessName: bizName,
          subscriptionId: subId,
          planName,
          expiryDateIso: expiresAtStr,
          daysRemaining: 0,
          intervalKey: 'post_expiry',
          subject: `Action Required: Your HOSPITALITY OS Subscription Has Expired — Renew Now`,
          heading: `Subscription Expired — Restore Full Access for {{business_name}}`,
          bodyHtml: `<p>Dear <strong>{{business_name}}</strong>,</p><p>Your <strong>HOSPITALITY OS</strong> (<strong>{{plan_name}}</strong>) subscription expired on <strong>{{expiry_date}}</strong> and its grace period has concluded.</p><p>All of your business records, guest history, and financial ledgers remain safely preserved. Kindly renew your subscription below to restore full staff and customer operations immediately.</p><p>Thank you for choosing HOSPITALITY OS.<br/>GNV Worldwide • HOSPITALITY OS Support Team</p>`,
        });
        if (!postRes.skippedDuplicate && postRes.logId) {
          result.remindersPostExpiry += 1;
        }
      }
      continue;
    }

    // 2. Past expiry date, inside grace period -> 'grace_period'
    if (nowMs >= expMs && nowMs < graceMs && status !== 'grace_period') {
      const deferredGraceNotice = await withTransaction(async (tx) => {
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

        return dispatchSubscriptionNotification(tx, {
          businessId,
          subscriptionId: subId,
          milestone: 'grace_period',
          title: `Urgent: ${graceDays}-Day Grace Period Active (${bizName})`,
          message: `Your GNV ${planName} subscription expired on ${expiresAtStr.slice(0, 10)}. Renew before ${graceEndsAtStr.slice(0, 10)} to prevent operational interruption.`,
          notifyPlatformAdmins: true,
          deferExternalDispatch: true,
        });
      });
      if (deferredGraceNotice) {
        await deliverDeferredSubscriptionNotice(db, deferredGraceNotice);
      }

      await sendSubscriptionReminderEmail(db, {
        businessId,
        businessName: bizName,
        subscriptionId: subId,
        planName,
        expiryDateIso: expiresAtStr,
        daysRemaining: 0,
        intervalKey: '0d',
        subject: `Urgent: Your HOSPITALITY OS Subscription Expired Today (${graceDays}-Day Grace Active)`,
        heading: `Subscription Grace Period Active — {{business_name}}`,
        bodyHtml: `<p>Dear <strong>{{business_name}}</strong>,</p><p>Your <strong>{{plan_name}}</strong> annual subscription reached its expiry date (<strong>{{expiry_date}}</strong>). You are currently inside a ${graceDays}-day grace period ending ${graceEndsAtStr.slice(0, 10)}.</p><p>Please renew now via Paystack or Bank Transfer to avoid any operational disruption.</p>`,
      });
      result.movedToGrace += 1;
      continue;
    }

    // 3. Proactive configurable reminders (default: 30d, 14d, 7d, 3d, 1d, 0d) before expiry
    if (nowMs < expMs || daysLeft === 0) {
      // Find the tightest matching configured interval threshold (e.g. if daysLeft=2, tightest interval >= 2 is 3d)
      const matchedInterval = configuredIntervals.find((threshold) => daysLeft <= threshold);
      if (matchedInterval === undefined) continue;

      const stageKey = `${matchedInterval}d`;
      if (lastStage === stageKey) continue;

      // Never step backwards to a looser interval if a tighter one was already processed
      const lastNumericMatch = lastStage.match(/^(\d+)d$/);
      if (lastNumericMatch && Number(lastNumericMatch[1]) < matchedInterval) {
        continue;
      }

      const milestoneMap: Record<number, SubscriptionMilestone> = {
        30: 'reminder_30d',
        14: 'reminder_14d',
        7: 'reminder_7d',
        3: 'reminder_3d',
        1: 'reminder_1d',
        0: 'reminder_0d',
      };
      const milestone: SubscriptionMilestone = milestoneMap[matchedInterval] || 'reminder_7d';

      const deferredReminderNotice: DeferredSubscriptionNotice | null = await withTransaction(async (tx) => {
        await tx
          .prepare(
            `UPDATE subscriptions SET status = 'expiring_soon', last_reminder_stage = ?, updated_at = ? WHERE id = ?`
          )
          .run(stageKey, nowStr, subId);
        await tx
          .prepare(`UPDATE licences SET status = 'expiring_soon', updated_at = ? WHERE subscription_id = ?`)
          .run(nowStr, subId);

        if (matchedInterval >= 30 || matchedInterval === 14) {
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
        }

        return dispatchSubscriptionNotification(tx, {
          businessId,
          subscriptionId: subId,
          milestone,
          title:
            daysLeft <= 0
              ? `Subscription Expires Today (${bizName})`
              : matchedInterval <= 7
                ? `Urgent Renewal Reminder: ${daysLeft} Day(s) Left`
                : `${matchedInterval}-Day Annual Renewal Reminder: ${bizName}`,
          message: `Your GNV ${planName} subscription expires on ${expiresAtStr.slice(0, 10)} (${Math.max(0, daysLeft)} days remaining). Renew early to add a full year from your current expiry date.`,
          notifyPlatformAdmins: matchedInterval <= 7 || matchedInterval >= 30,
          deferExternalDispatch: true,
        });
      });
      if (deferredReminderNotice) {
        await deliverDeferredSubscriptionNotice(db, deferredReminderNotice);
      }

      const emailRes = await sendSubscriptionReminderEmail(db, {
        businessId,
        businessName: bizName,
        subscriptionId: subId,
        planName,
        expiryDateIso: expiresAtStr,
        daysRemaining: Math.max(0, daysLeft),
        intervalKey: stageKey,
        subject:
          daysLeft <= 0
            ? `Action Today: Your HOSPITALITY OS Subscription Expires Today`
            : `Your HOSPITALITY OS Subscription Expires Soon (${daysLeft} Day${daysLeft === 1 ? '' : 's'} Left)`,
        heading:
          daysLeft <= 0
            ? `Your Subscription Expires Today — {{plan_name}}`
            : `Annual Subscription Renewal Reminder — {{days_remaining}} Day(s) Remaining`,
        bodyHtml: `<p>Dear <strong>{{business_name}}</strong>,</p><p>This is a friendly reminder that your <strong>HOSPITALITY OS</strong> (<strong>{{plan_name}}</strong>) subscription will expire on <strong>{{expiry_date}}</strong>.</p><p>You have <strong>{{days_remaining}} day(s)</strong> remaining.</p><p>To continue enjoying uninterrupted access to your hospitality management platform, kindly renew your subscription before the expiry date using Paystack or Bank Transfer.</p><p>Thank you for choosing HOSPITALITY OS.<br/>GNV Worldwide • HOSPITALITY OS Support Team</p>`,
      });

      if (!emailRes.skippedDuplicate) {
        if (matchedInterval >= 30) result.reminders30d += 1;
        else if (matchedInterval >= 14) result.reminders14d += 1;
        else if (matchedInterval >= 7) result.reminders7d += 1;
        else if (matchedInterval >= 3) result.reminders3d += 1;
        else if (matchedInterval >= 1) result.reminders1d += 1;
        else result.reminders0d += 1;
      }
    }
  }

  return result;
}

export async function runScheduledMaintenance(db: DbClient, referenceDate: Date = new Date()) {
  const lifecycle = await runSubscriptionLifecycleSweep(db, referenceDate);
  const emailQueue = await runEmailCentreSweep(db, referenceDate);
  const guestIdRetention = await purgeExpiredGuestIdDocuments(db);
  const autoClosedShifts = await runAutoShiftClosingSweep(db);
  const timestamp = nowIso();
  await recordAuditLog(db, {
    businessId: null,
    actorUserId: null,
    actorName: 'Platform Scheduled Maintenance',
    action: 'scheduled_maintenance_sweep_executed',
    entityType: 'scheduler',
    entityId: 'maintenance',
    newValue: { timestamp, lifecycle, emailQueue, guestIdRetention, autoClosedShifts },
  });
  return { timestamp, lifecycle, emailQueue, guestIdRetention, autoClosedShifts };
}
