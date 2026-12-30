import type { DbClient } from '@/lib/db/client';
import { nowIso, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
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
  trialReminders3d: number;
  trialReminders1d: number;
  trialExpired: number;
  failedTenants: number;
  errors: string[];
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

  const { withPlatformReadOrWrite } = await import('@/lib/auth/pg-auth-rpc');
  const rows = (await withPlatformReadOrWrite(db, 'gnv_subscription_cron', (exec) =>
    exec
      .prepare(
        `SELECT s.*, b.name AS business_name, b.timezone AS business_timezone, b.status AS business_status
         FROM subscriptions s
         JOIN businesses b ON b.id = s.business_id
         WHERE s.status IN ('active', 'expiring_soon', 'grace_period', 'expired')
           AND COALESCE(b.status, 'active') NOT IN ('archived', 'deactivated')
           AND s.expires_at IS NOT NULL`
      )
      .all()
  )) as Array<Record<string, unknown>>;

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
    trialReminders3d: 0,
    trialReminders1d: 0,
    trialExpired: 0,
    failedTenants: 0,
    errors: [],
  };

  const nowMs = referenceDate.getTime();
  const nowStr = referenceDate.toISOString();

  for (const sub of rows) {
    try {
    const subId = String(sub.id);
    const businessId = String(sub.business_id);
    const bizName = String(sub.business_name);
    const bizTz = String(sub.business_timezone || 'Africa/Lagos');
    const bizStatus = String(sub.business_status || 'active');
    const planName = String(sub.plan_name);
    const status = String(sub.status);
    const isTrial = Number(sub.is_trial || 0) === 1;
    const expiresAtStr = String(sub.expires_at);
    const expMs = new Date(expiresAtStr).getTime();
    const graceDays = isTrial ? 0 : Number(sub.grace_period_days ?? 7);
    const graceEndsAtStr = isTrial
      ? expiresAtStr
      : sub.grace_ends_at
      ? String(sub.grace_ends_at)
      : addDays(expiresAtStr, graceDays).toISOString();
    const graceMs = new Date(graceEndsAtStr).getTime();
    const lastStage = String(sub.last_reminder_stage || '');
    const daysLeft = getTimezoneCalendarDaysLeft(expiresAtStr, bizTz, referenceDate);

    // 0. Dedicated 7-day free trial lifecycle (strict 0-day grace, UTC expiry, idempotent 3d / 1d / expired emails)
    if (isTrial) {
      if (nowMs >= expMs) {
        if (status !== 'expired' || lastStage !== 'trial_expired') {
      const deferredTrialExpiredNotice = await withTenantTransaction(businessId, async (tx) => {
        const lockedSub = (await tx
          .prepare(
            `SELECT status, last_reminder_stage FROM subscriptions WHERE id = ? AND business_id = ? LIMIT 1${
              tx.dialect === 'postgres' ? ' FOR UPDATE' : ''
            }`
          )
          .get(subId, businessId)) as { status: string; last_reminder_stage: string | null } | undefined;
        if (!lockedSub || (lockedSub.status === 'expired' && lockedSub.last_reminder_stage === 'trial_expired')) {
          return null;
        }
        const liveStatus = lockedSub.status;
        await tx
          .prepare(
            `UPDATE subscriptions
             SET status = 'expired', grace_period_days = 0, grace_ends_at = ?, last_reminder_stage = 'trial_expired', updated_at = ?
             WHERE id = ?`
          )
          .run(expiresAtStr, nowStr, subId);
        await tx
          .prepare(`UPDATE licences SET status = 'expired', updated_at = ? WHERE subscription_id = ?`)
          .run(nowStr, subId);

        if (liveStatus !== 'expired') {
          await recordAuditLog(tx, {
            businessId,
            actorName: 'GNV Subscription Scheduler',
            action: 'trial_auto_expired',
            entityType: 'subscription',
            entityId: subId,
            previousValue: { status: liveStatus },
            newValue: { status: 'expired', trialEndsAt: expiresAtStr },
          });
        }

        return dispatchSubscriptionNotification(tx, {
          businessId,
          subscriptionId: subId,
          milestone: 'trial_expired',
          title: `Your 7-Day Free Trial Has Expired (${bizName})`,
          message: `Your 7-day Enterprise trial ended on ${expiresAtStr.slice(0, 10)}. All business records, guest profiles, inventory, and reports remain safely preserved—select Essential, Professional, or Enterprise to unlock operations.`,
          notifyPlatformAdmins: true,
          adminTitle: `7-Day Free Trial Expired: ${bizName}`,
          adminMessage: `${bizName} completed its 7-day trial without converting yet (data preserved, operations restricted).`,
          deferExternalDispatch: true,
        });
      });
          if (deferredTrialExpiredNotice) {
            await deliverDeferredSubscriptionNotice(db, deferredTrialExpiredNotice);
          }
          if (status !== 'expired') result.movedToExpired += 1;

          const trialExpEmail = await sendSubscriptionReminderEmail(db, {
            businessId,
            businessName: bizName,
            subscriptionId: subId,
            planName,
            expiryDateIso: expiresAtStr,
            daysRemaining: 0,
            intervalKey: 'trial_expired',
            subject: `Your 7-Day HOSPITALITY OS Free Trial Has Expired — Upgrade to Continue`,
            heading: `Your 7-Day Free Trial Ended — {{business_name}}`,
            bodyHtml: `<p>Dear <strong>{{business_name}}</strong>,</p><p>Your 7-day <strong>HOSPITALITY OS</strong> free trial ended on <strong>{{expiry_date}}</strong>.</p><p><strong>All your business data, reservations, customer records, inventory, and financial reports remain safely preserved.</strong> Choose Essential, Professional, or Enterprise in Subscription &amp; Billing and complete payment via Paystack or UBA Bank Transfer to resume immediately.</p>`,
          });
          if (!trialExpEmail.skippedDuplicate) {
            result.trialExpired += 1;
            result.remindersPostExpiry += 1;
          }
        }
        continue;
      }

      const hoursRemaining = (expMs - nowMs) / 3_600_000;
      const trialStage: 'trial_1d' | 'trial_3d' | null =
        hoursRemaining <= 24 ? 'trial_1d' : hoursRemaining <= 72 ? 'trial_3d' : null;
      if (!trialStage) continue;
      if (lastStage === trialStage) continue;
      if (trialStage === 'trial_3d' && lastStage === 'trial_1d') continue;

      const trialDaysLeftDisplay = trialStage === 'trial_1d' ? 1 : Math.min(3, Math.max(2, Math.ceil(hoursRemaining / 24)));
      const milestone: SubscriptionMilestone = trialStage;

      const deferredTrialReminder = await withTenantTransaction(businessId, async (tx) => {
        await tx
          .prepare(
            `UPDATE subscriptions SET status = 'expiring_soon', last_reminder_stage = ?, updated_at = ? WHERE id = ?`
          )
          .run(trialStage, nowStr, subId);
        await tx
          .prepare(`UPDATE licences SET status = 'expiring_soon', updated_at = ? WHERE subscription_id = ?`)
          .run(nowStr, subId);

        return dispatchSubscriptionNotification(tx, {
          businessId,
          subscriptionId: subId,
          milestone,
          title:
            trialStage === 'trial_1d'
              ? `Final Day: Your 7-Day Free Trial Ends Tomorrow (${bizName})`
              : `3 Days Remaining on Your 7-Day Free Trial (${bizName})`,
          message: `Your 7-day Enterprise trial ends on ${expiresAtStr.slice(0, 10)}. Upgrade to Essential, Professional, or Enterprise in Manager -> Subscription & Billing to avoid any interruption.`,
          notifyPlatformAdmins: trialStage === 'trial_1d',
          deferExternalDispatch: true,
        });
      });
      if (deferredTrialReminder) {
        await deliverDeferredSubscriptionNotice(db, deferredTrialReminder);
      }

      const trialEmailRes = await sendSubscriptionReminderEmail(db, {
        businessId,
        businessName: bizName,
        subscriptionId: subId,
        planName,
        expiryDateIso: expiresAtStr,
        daysRemaining: trialDaysLeftDisplay,
        intervalKey: trialStage,
        subject:
          trialStage === 'trial_1d'
            ? `Urgent: 1 Day Left in Your HOSPITALITY OS 7-Day Free Trial`
            : `Reminder: ${trialDaysLeftDisplay} Days Left in Your HOSPITALITY OS 7-Day Free Trial`,
        heading:
          trialStage === 'trial_1d'
            ? `Final 24 Hours of Your Free Trial — {{business_name}}`
            : `{{days_remaining}} Days Remaining in Your 7-Day Free Trial`,
        bodyHtml: `<p>Dear <strong>{{business_name}}</strong>,</p><p>Your 7-day <strong>HOSPITALITY OS</strong> Enterprise free trial expires on <strong>{{expiry_date}}</strong> ({{days_remaining}} day(s) left).</p><p>Upgrade anytime to Essential, Professional, or Enterprise in Subscription &amp; Billing so your team stays online without interruption.</p>`,
      });
      if (!trialEmailRes.skippedDuplicate) {
        if (trialStage === 'trial_1d') {
          result.trialReminders1d += 1;
          result.reminders1d += 1;
        } else {
          result.trialReminders3d += 1;
          result.reminders3d += 1;
        }
      }
      continue;
    }

      // 1. Expired past grace period -> LOCKED ('expired') + post-expiry renewal email
    if (nowMs >= graceMs) {
      if (status !== 'expired') {
        const deferredExpiredNotice = await withTenantTransaction(businessId, async (tx) => {
          const lockedSub = (await tx
            .prepare(
              `SELECT status FROM subscriptions WHERE id = ? AND business_id = ? LIMIT 1${
                tx.dialect === 'postgres' ? ' FOR UPDATE' : ''
              }`
            )
            .get(subId, businessId)) as { status: string } | undefined;
          if (!lockedSub || lockedSub.status === 'expired') {
            return null;
          }
          const liveStatus = lockedSub.status;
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
            previousValue: { status: liveStatus },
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
          result.movedToExpired += 1;
        }
      }

      if (emailSettings.sendPostExpiryReminder && bizStatus !== 'suspended') {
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
      const deferredGraceNotice = await withTenantTransaction(businessId, async (tx) => {
        const lockedSub = (await tx
          .prepare(
            `SELECT status FROM subscriptions WHERE id = ? AND business_id = ? LIMIT 1${
              tx.dialect === 'postgres' ? ' FOR UPDATE' : ''
            }`
          )
          .get(subId, businessId)) as { status: string } | undefined;
        if (!lockedSub || lockedSub.status === 'grace_period' || lockedSub.status === 'expired') {
          return null;
        }
        const liveStatus = lockedSub.status;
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
          previousValue: { status: liveStatus },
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
        if (bizStatus !== 'suspended') {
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
        }
        result.movedToGrace += 1;
      }
      continue;
    }

    // 3. Proactive configurable reminders (default: 30d, 14d, 7d, 3d, 1d, 0d) before expiry
    //    Do not issue proactive renewal invoices or reminder emails for suspended businesses
    if (bizStatus !== 'suspended' && (nowMs < expMs || daysLeft === 0)) {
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

      const deferredReminderNotice: DeferredSubscriptionNotice | null = await withTenantTransaction(businessId, async (tx) => {
        const lockedSub = (await tx
          .prepare(
            `SELECT status, last_reminder_stage FROM subscriptions WHERE id = ? AND business_id = ? LIMIT 1${
              tx.dialect === 'postgres' ? ' FOR UPDATE' : ''
            }`
          )
          .get(subId, businessId)) as { status: string; last_reminder_stage: string | null } | undefined;
        if (!lockedSub) return null;
        const liveLast = String(lockedSub.last_reminder_stage || '');
        if (liveLast === stageKey) return null;
        const liveNum = liveLast.match(/^(\d+)d$/);
        if (liveNum && Number(liveNum[1]) < matchedInterval) return null;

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
    } catch (err) {
      result.failedTenants += 1;
      result.errors.push(`${String(sub.business_id || 'unknown')}: ${(err as Error)?.message || 'failed'}`);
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
  const writeMaintenanceAudit = async (exec: DbClient) =>
    recordAuditLog(exec, {
      businessId: null,
      actorUserId: null,
      actorName: 'Platform Scheduled Maintenance',
      action: 'scheduled_maintenance_sweep_executed',
      entityType: 'scheduler',
      entityId: 'maintenance',
      newValue: { timestamp, lifecycle, emailQueue, guestIdRetention, autoClosedShifts },
    });
  if (db.dialect === 'postgres') {
    await withPlatformAdminTransaction('gnv_platform_scheduler', writeMaintenanceAudit);
  } else {
    await writeMaintenanceAudit(db);
  }
  return { timestamp, lifecycle, emailQueue, guestIdRetention, autoClosedShifts };
}
