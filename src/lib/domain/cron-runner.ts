import { getPgPool, newId, useSqlite, withPlatformAdminTransaction, type DbClient } from '@/lib/db/client';

export interface CronJobCatalogEntry {
  key: string;
  label: string;
  scheduleExpr: string;
  intervalMs: number;
  lockKeyNum: number;
  auditActions: string[];
}

export const CRON_JOB_CATALOG: readonly CronJobCatalogEntry[] = [
  {
    key: 'subscriptions',
    label: 'Subscription Lifecycle & Trial Sweep',
    scheduleExpr: '0 2 * * *',
    intervalMs: 24 * 60 * 60 * 1000,
    lockKeyNum: 41001,
    auditActions: ['scheduled_maintenance_sweep_executed', 'cron_subscriptions_executed'],
  },
  {
    key: 'emails',
    label: 'Scheduled Email Campaign & Retry Dispatch',
    scheduleExpr: '0 */2 * * *',
    intervalMs: 2 * 60 * 60 * 1000,
    lockKeyNum: 41002,
    auditActions: ['email_scheduler_cron_executed', 'scheduled_email_campaign_sent'],
  },
  {
    key: 'refund-recovery',
    label: 'Stale Refund Reconciliation Sweep',
    scheduleExpr: '*/10 * * * *',
    intervalMs: 10 * 60 * 1000,
    lockKeyNum: 41003,
    auditActions: ['cron_refund_recovery_executed', 'refund_recovery_completed'],
  },
  {
    key: 'closing',
    label: 'Daily Branch Closing Automation',
    scheduleExpr: '0 0 * * *',
    intervalMs: 24 * 60 * 60 * 1000,
    lockKeyNum: 41004,
    auditActions: ['cron_daily_sales_closing_executed', 'cron_closing_executed', 'daily_closing_report_submitted'],
  },
  {
    key: 'menus',
    label: 'Scheduled Menu Publish Automation',
    scheduleExpr: '*/15 * * * *',
    intervalMs: 15 * 60 * 1000,
    lockKeyNum: 41005,
    auditActions: ['cron_menu_publish_executed', 'cron_menus_executed', 'menu_schedule_published'],
  },
  {
    key: 'orders-escalation',
    label: 'Kitchen/Bar Order Delay Escalation',
    scheduleExpr: '*/5 * * * *',
    intervalMs: 5 * 60 * 1000,
    lockKeyNum: 41006,
    auditActions: ['cron_orders_escalation_executed'],
  },
  {
    key: 'retention',
    label: 'Guest Data & Compliance Retention Purge',
    scheduleExpr: '0 3 * * *',
    intervalMs: 24 * 60 * 60 * 1000,
    lockKeyNum: 41007,
    auditActions: ['guest_id_retention_cron_executed', 'guest_id_retention_purged', 'cron_retention_executed', 'guest_id_purged'],
  },
  {
    key: 'birthdays',
    label: 'CEO Birthday Greeting Sweep (7:00 AM Africa/Lagos)',
    scheduleExpr: '0 6 * * *',
    intervalMs: 24 * 60 * 60 * 1000,
    lockKeyNum: 41008,
    auditActions: ['ceo_birthday_cron_executed', 'ceo_birthday_greeting_sent'],
  },
] as const;

export function getCronCatalogEntry(jobKey: string): CronJobCatalogEntry {
  return (
    CRON_JOB_CATALOG.find((c) => c.key === jobKey) || {
      key: jobKey,
      label: jobKey,
      scheduleExpr: '0 * * * *',
      intervalMs: 60 * 60 * 1000,
      lockKeyNum: 41999,
      auditActions: [],
    }
  );
}

const activeInProcessLocks = new Set<string>();

export function computeNextScheduledAt(jobKey: string, fromDate: Date = new Date()): string {
  const entry = getCronCatalogEntry(jobKey);
  return new Date(fromDate.getTime() + entry.intervalMs).toISOString();
}

export async function withExponentialBackoff<T>(
  fn: () => Promise<T>,
  options: { maxRetries?: number; baseDelayMs?: number } = {}
): Promise<{ result: T; retriesUsed: number }> {
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const baseDelayMs = Math.max(10, options.baseDelayMs ?? 150);
  let attempt = 0;
  while (true) {
    try {
      const result = await fn();
      return { result, retriesUsed: attempt };
    } catch (err) {
      if (attempt >= maxRetries) {
        throw err;
      }
      const delayMs = baseDelayMs * 2 ** attempt;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function acquireDistributedCronLock(jobKey: string): Promise<{
  acquired: boolean;
  release: () => Promise<void>;
}> {
  if (activeInProcessLocks.has(jobKey)) {
    return { acquired: false, release: async () => {} };
  }
  activeInProcessLocks.add(jobKey);

  if (useSqlite()) {
    return {
      acquired: true,
      release: async () => {
        activeInProcessLocks.delete(jobKey);
      },
    };
  }

  const entry = getCronCatalogEntry(jobKey);
  const pool = getPgPool();
  const client = await pool.connect();
  try {
    const res = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [
      entry.lockKeyNum,
    ]);
    if (!res.rows[0]?.locked) {
      client.release();
      activeInProcessLocks.delete(jobKey);
      return { acquired: false, release: async () => {} };
    }
    return {
      acquired: true,
      release: async () => {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [entry.lockKeyNum]);
        } catch {
          // ignore connection teardown errors on unlock
        } finally {
          client.release();
          activeInProcessLocks.delete(jobKey);
        }
      },
    };
  } catch (err) {
    client.release();
    activeInProcessLocks.delete(jobKey);
    throw err;
  }
}

async function writeCronExecutionRecord(
  db: DbClient,
  row: {
    id: string;
    jobKey: string;
    jobLabel: string;
    scheduleExpr: string;
    triggerSource: 'scheduled' | 'manual';
    status: 'running' | 'succeeded' | 'partial_failure' | 'failed' | 'skipped_locked';
    startedAt: string;
    finishedAt: string | null;
    durationMs: number;
    retryCount: number;
    itemsProcessed: number;
    itemsFailed: number;
    tenantsAffected: number;
    errorMessage: string;
    detailsJson: string;
    nextScheduledAt: string | null;
  }
): Promise<void> {
  const execInsert = async (exec: DbClient) => {
    await exec
      .prepare(
        `INSERT INTO cron_job_executions (
           id, job_key, job_label, schedule_expr, trigger_source, status,
           started_at, finished_at, duration_ms, retry_count,
           items_processed, items_failed, tenants_affected, error_message, details_json, next_scheduled_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.jobKey,
        row.jobLabel,
        row.scheduleExpr,
        row.triggerSource,
        row.status,
        row.startedAt,
        row.finishedAt,
        row.durationMs,
        row.retryCount,
        row.itemsProcessed,
        row.itemsFailed,
        row.tenantsAffected,
        row.errorMessage.slice(0, 1000),
        row.detailsJson,
        row.nextScheduledAt
      );
  };

  try {
    if (db.dialect === 'postgres' && db.rlsContext !== 'platform') {
      await withPlatformAdminTransaction('gnv_cron_monitor', execInsert);
    } else {
      await execInsert(db);
    }
  } catch (err) {
    const code = (err as { code?: string })?.code;
    const msg = String((err as Error)?.message || '');
    // Safe fallback if table doesn't exist in an older unmigrated database
    if (code === '42P01' || msg.includes('no such table')) {
      return;
    }
    throw err;
  }
}

export interface MonitoredCronMetrics {
  itemsProcessed?: number;
  itemsFailed?: number;
  tenantsAffected?: number;
  partialFailure?: boolean;
  details?: Record<string, unknown>;
}

export async function executeMonitoredCronJob<T extends MonitoredCronMetrics>(
  db: DbClient,
  params: {
    jobKey: string;
    triggerSource?: 'scheduled' | 'manual';
    maxRetries?: number;
    run: () => Promise<T>;
  }
): Promise<{
  ok: boolean;
  status: 'succeeded' | 'partial_failure' | 'failed' | 'skipped_locked';
  executionId: string;
  durationMs: number;
  retryCount: number;
  data?: T;
  error?: string;
}> {
  const catalog = getCronCatalogEntry(params.jobKey);
  const triggerSource = params.triggerSource || 'scheduled';
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const executionId = newId('cronx');
  const nextScheduledAt = computeNextScheduledAt(params.jobKey, new Date(startedMs));

  const lock = await acquireDistributedCronLock(params.jobKey);
  if (!lock.acquired) {
    const finishedAt = new Date().toISOString();
    await writeCronExecutionRecord(db, {
      id: executionId,
      jobKey: params.jobKey,
      jobLabel: catalog.label,
      scheduleExpr: catalog.scheduleExpr,
      triggerSource,
      status: 'skipped_locked',
      startedAt,
      finishedAt,
      durationMs: Math.max(0, Date.now() - startedMs),
      retryCount: 0,
      itemsProcessed: 0,
      itemsFailed: 0,
      tenantsAffected: 0,
      errorMessage: 'Skipped overlapping execution (distributed lock held by another worker).',
      detailsJson: '{}',
      nextScheduledAt,
    });
    return {
      ok: true,
      status: 'skipped_locked',
      executionId,
      durationMs: Math.max(0, Date.now() - startedMs),
      retryCount: 0,
    };
  }

  try {
    const { result, retriesUsed } = await withExponentialBackoff(params.run, {
      maxRetries: params.maxRetries ?? 2,
      baseDelayMs: 150,
    });
    const durationMs = Math.max(1, Date.now() - startedMs);
    const itemsProcessed = Number(result.itemsProcessed || 0);
    const itemsFailed = Number(result.itemsFailed || 0);
    const tenantsAffected = Number(result.tenantsAffected || 0);
    const finalStatus = result.partialFailure || itemsFailed > 0 ? 'partial_failure' : 'succeeded';

    await writeCronExecutionRecord(db, {
      id: executionId,
      jobKey: params.jobKey,
      jobLabel: catalog.label,
      scheduleExpr: catalog.scheduleExpr,
      triggerSource,
      status: finalStatus,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
      retryCount: retriesUsed,
      itemsProcessed,
      itemsFailed,
      tenantsAffected,
      errorMessage: '',
      detailsJson: JSON.stringify(result.details || {}),
      nextScheduledAt,
    });

    return {
      ok: true,
      status: finalStatus,
      executionId,
      durationMs,
      retryCount: retriesUsed,
      data: result,
    };
  } catch (err) {
    const durationMs = Math.max(1, Date.now() - startedMs);
    const msg = (err as Error)?.message || 'Cron execution failed';
    await writeCronExecutionRecord(db, {
      id: executionId,
      jobKey: params.jobKey,
      jobLabel: catalog.label,
      scheduleExpr: catalog.scheduleExpr,
      triggerSource,
      status: 'failed',
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
      retryCount: params.maxRetries ?? 2,
      itemsProcessed: 0,
      itemsFailed: 1,
      tenantsAffected: 0,
      errorMessage: msg,
      detailsJson: '{}',
      nextScheduledAt,
    });
    return {
      ok: false,
      status: 'failed',
      executionId,
      durationMs,
      retryCount: params.maxRetries ?? 2,
      error: msg,
    };
  } finally {
    await lock.release();
  }
}
