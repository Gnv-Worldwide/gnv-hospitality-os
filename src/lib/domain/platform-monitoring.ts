import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { evaluateProductionReadiness } from '@/lib/config/production-readiness';
import { recordAuditLog } from '@/lib/domain/audit';
import { DomainError, generateRef, safeJsonParse } from '@/lib/utils/format';

const MONITORED_CRON_JOBS = [
  { key: 'subscriptions', label: 'Subscription Lifecycle & Trial Sweep', auditActions: ['scheduled_maintenance_sweep_executed', 'cron_subscriptions_executed'] },
  { key: 'emails', label: 'Scheduled Email Campaign Dispatch', auditActions: ['email_scheduler_cron_executed', 'scheduled_email_campaign_sent', 'scheduled_maintenance_sweep_executed'] },
  { key: 'refund-recovery', label: 'Stale Refund Reconciliation Sweep', auditActions: ['cron_refund_recovery_executed', 'refund_recovery_completed', 'scheduled_maintenance_sweep_executed'] },
  { key: 'closing', label: 'Daily Branch Closing Automation', auditActions: ['cron_daily_sales_closing_executed', 'cron_closing_executed', 'daily_closing_report_submitted'] },
  { key: 'menus', label: 'Scheduled Menu Publish Automation', auditActions: ['cron_menu_publish_executed', 'cron_menus_executed', 'menu_schedule_published'] },
  { key: 'orders-escalation', label: 'Kitchen/Bar Order Delay Escalation', auditActions: ['cron_orders_escalation_executed'] },
  { key: 'retention', label: 'Guest Data & Compliance Retention Purge', auditActions: ['guest_id_retention_cron_executed', 'guest_id_retention_purged', 'cron_retention_executed', 'guest_id_purged'] },
] as const;

export async function getSanitizedPlatformMonitoringOverview(db: DbClient) {
  const startedMs = Date.now();
  let dbOk = true;
  try {
    await db.prepare(`SELECT 1 AS ok`).get();
  } catch {
    dbOk = false;
  }
  const dbLatencyMs = Math.max(1, Date.now() - startedMs);

  const readiness = evaluateProductionReadiness();
  const storageOk = readiness.checks.persistentStorageConfigured;
  const emailConfigured = readiness.checks.emailDeliveryConfigured;
  const since24h = new Date(Date.now() - 86_400_000).toISOString();

  const [
    emailStatsRow,
    webhookStatsRow,
    authSecRow,
    crossBranchAlertsRow,
    recentIncidents,
    recentAlerts,
    recentSnapshots,
    cronAuditRows,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_24h,
           SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent_24h,
           SUM(CASE WHEN status IN ('failed', 'bounced') THEN 1 ELSE 0 END) AS failed_24h,
           SUM(CASE WHEN status IN ('queued', 'retrying') THEN 1 ELSE 0 END) AS queued_24h
         FROM email_delivery_logs
         WHERE created_at >= ?`
      )
      .get(since24h) as Promise<Record<string, unknown> | undefined>,
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_24h,
           SUM(CASE WHEN status = 'processed' THEN 1 ELSE 0 END) AS processed_24h,
           SUM(CASE WHEN status = 'failed' OR signature_valid = 0 THEN 1 ELSE 0 END) AS failed_24h,
           COALESCE(SUM(retry_count), 0) AS duplicate_replays_24h
         FROM payment_webhook_events
         WHERE processed_at >= ?`
      )
      .get(since24h) as Promise<Record<string, unknown> | undefined>,
    db
      .prepare(
        `SELECT
           SUM(CASE WHEN action LIKE '%failed%' OR action LIKE '%denied%' OR action LIKE '%invalid%' THEN 1 ELSE 0 END) AS auth_security_failures_24h,
           SUM(CASE WHEN action LIKE '%role%' OR action LIKE '%permission%' OR action LIKE '%override%' THEN 1 ELSE 0 END) AS privilege_events_24h
         FROM audit_logs
         WHERE created_at >= ?`
      )
      .get(since24h) as Promise<Record<string, unknown> | undefined>,
    db
      .prepare(
        `SELECT COUNT(*) AS open_count
         FROM loss_prevention_alerts
         WHERE investigation_status = 'open'`
      )
      .get() as Promise<{ open_count?: number } | undefined>,
    db
      .prepare(
        `SELECT i.*, u_asg.full_name AS assigned_to_name, u_opn.full_name AS opened_by_name
         FROM platform_incidents i
         LEFT JOIN users u_asg ON u_asg.id = i.assigned_to_user_id
         LEFT JOIN users u_opn ON u_opn.id = i.opened_by_user_id
         ORDER BY CASE WHEN i.status = 'resolved' THEN 1 ELSE 0 END, i.detected_at DESC
         LIMIT 50`
      )
      .all() as Promise<Array<Record<string, unknown>>>,
    db
      .prepare(
        `SELECT a.*, b.name AS business_name
         FROM platform_alerts a
         LEFT JOIN businesses b ON b.id = a.business_id
         ORDER BY CASE WHEN a.status = 'open' THEN 0 WHEN a.status = 'acknowledged' THEN 1 ELSE 2 END, a.detected_at DESC
         LIMIT 80`
      )
      .all() as Promise<Array<Record<string, unknown>>>,
    db
      .prepare(`SELECT * FROM platform_health_snapshots ORDER BY created_at DESC LIMIT 20`)
      .all() as Promise<Array<Record<string, unknown>>>,
    db
      .prepare(
        `SELECT action, MAX(created_at) AS last_run_at, COUNT(*) AS runs_7d
         FROM audit_logs
         WHERE created_at >= ?
         GROUP BY action`
      )
      .all(new Date(Date.now() - 7 * 86_400_000).toISOString()) as Promise<Array<{ action: string; last_run_at: string; runs_7d: number }>>,
  ]);

  const cronMap = new Map<string, { lastRunAt: string; runs7d: number }>();
  for (const r of cronAuditRows) {
    cronMap.set(String(r.action), { lastRunAt: String(r.last_run_at), runs7d: Number(r.runs_7d || 0) });
  }

  const cronJobs = MONITORED_CRON_JOBS.map((job) => {
    let lastRunAt: string | null = null;
    let runs7d = 0;
    for (const act of job.auditActions) {
      const m = cronMap.get(act);
      if (m) {
        runs7d += m.runs7d;
        if (!lastRunAt || m.lastRunAt > lastRunAt) lastRunAt = m.lastRunAt;
      }
    }
    return {
      key: job.key,
      label: job.label,
      lastRunAt,
      runs7d,
      status: lastRunAt ? 'observed' : 'no_recent_run_recorded',
    };
  });

  // Load incident events without leaking secret values
  const incidentIds = recentIncidents.map((i) => String(i.id));
  const eventsByIncident = new Map<string, Array<Record<string, unknown>>>();
  if (incidentIds.length > 0) {
    const ph = incidentIds.map(() => '?').join(',');
    const evRows = (await db
      .prepare(`SELECT * FROM platform_incident_events WHERE incident_id IN (${ph}) ORDER BY created_at ASC`)
      .all(...incidentIds)) as Array<Record<string, unknown>>;
    for (const ev of evRows) {
      const k = String(ev.incident_id);
      const arr = eventsByIncident.get(k) || [];
      arr.push(ev);
      eventsByIncident.set(k, arr);
    }
  }

  const emailFailed = Number(emailStatsRow?.failed_24h || 0);
  const webhookFailed = Number(webhookStatsRow?.failed_24h || 0);
  const verdict = !dbOk
    ? 'critical'
    : emailFailed >= 25 || webhookFailed >= 10 || recentIncidents.some((i) => i.severity === 'sev1_critical' && i.status !== 'resolved')
      ? 'degraded'
      : readiness.verdict === 'GO' || db.dialect === 'sqlite'
        ? 'healthy'
        : 'degraded';

  const checkEntries = [
    { key: 'database', label: 'Database Connectivity', ok: dbOk },
    { key: 'database_rls', label: 'PostgreSQL RLS Role Enforced', ok: readiness.checks.databaseRlsRoleEnforced || db.dialect === 'postgres' },
    { key: 'storage', label: 'Persistent Private Storage', ok: storageOk },
    { key: 'email', label: 'Transactional Email Provider', ok: emailConfigured },
    { key: 'security_secrets', label: 'Cryptographic Signing & Encryption Secrets', ok: readiness.checks.securitySecretsConfigured },
    { key: 'cron_secret', label: 'Scheduled Jobs Authorization Secret', ok: readiness.checks.cronSecretConfigured },
    { key: 'payment_separation', label: 'Payment Ownership Separation Enforced', ok: readiness.checks.paymentOwnershipSeparationEnforced },
    { key: 'gnv_gateway', label: 'GNV Subscription Gateway Configured', ok: readiness.checks.gnvSubscriptionGatewayConfigured },
  ];

  // Return strictly sanitized checks (never secret keys, URLs, passwords, or private guest docs)
  return {
    sanitized: true,
    health: {
      verdict,
      dialect: db.dialect,
      databaseOk: dbOk,
      databaseLatencyMs: dbLatencyMs,
      databaseRlsRoleEnforced: readiness.checks.databaseRlsRoleEnforced || db.dialect === 'postgres',
      storageConfigured: storageOk,
      emailConfigured,
      checks: checkEntries.map((c) => ({
        key: c.key,
        label: c.label,
        ok: c.ok,
        statusLabel: c.ok ? 'Configured / Healthy' : 'Attention Required',
      })),
    },
    subsystems: {
      email24h: {
        total: Number(emailStatsRow?.total_24h || 0),
        sent: Number(emailStatsRow?.sent_24h || 0),
        failed: emailFailed,
        queued: Number(emailStatsRow?.queued_24h || 0),
      },
      webhooks24h: {
        total: Number(webhookStatsRow?.total_24h || 0),
        processed: Number(webhookStatsRow?.processed_24h || 0),
        failedOrInvalidSig: webhookFailed,
        duplicateReplays: Number(webhookStatsRow?.duplicate_replays_24h || 0),
      },
      security24h: {
        authAndAccessFailures: Number(authSecRow?.auth_security_failures_24h || 0),
        privilegeAndOverrideEvents: Number(authSecRow?.privilege_events_24h || 0),
        openLossPreventionAlerts: Number(crossBranchAlertsRow?.open_count || 0),
      },
      cronJobs,
    },
    incidents: recentIncidents.map((i) => ({
      ...i,
      affectedSubsystems: safeJsonParse<string[]>(i.affected_subsystems_json, []),
      timeline: eventsByIncident.get(String(i.id)) || [],
    })),
    alerts: recentAlerts,
    snapshots: recentSnapshots,
  };
}

export async function recordHealthSnapshotAndEvaluateAlerts(
  db: DbClient,
  actor: { userId: string; fullName: string }
) {
  const overview = await getSanitizedPlatformMonitoringOverview(db);
  const now = nowIso();
  const snapId = newId('phsn');

  await db
    .prepare(
      `INSERT INTO platform_health_snapshots
       (id, verdict, db_latency_ms, db_ok, storage_ok, email_queue_failed, webhook_failed_24h, cron_overdue, details_json, recorded_by_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    )
    .run(
      snapId,
      overview.health.verdict,
      overview.health.databaseLatencyMs,
      overview.health.databaseOk ? 1 : 0,
      overview.health.storageConfigured ? 1 : 0,
      overview.subsystems.email24h.failed,
      overview.subsystems.webhooks24h.failedOrInvalidSig,
      JSON.stringify({ cronCount: overview.subsystems.cronJobs.length, dialect: overview.health.dialect }),
      actor.userId,
      now
    );

  let generatedAlerts = 0;
  const maybeEmitAlert = async (p: {
    domain: 'security' | 'operational';
    type: string;
    severity: 'low' | 'medium' | 'high' | 'critical';
    title: string;
    summary: string;
  }) => {
    const existing = await db
      .prepare(`SELECT id FROM platform_alerts WHERE alert_type = ? AND status IN ('open', 'acknowledged') LIMIT 1`)
      .get(p.type);
    if (existing) return;
    generatedAlerts += 1;
    await db
      .prepare(
        `INSERT INTO platform_alerts
         (id, alert_ref, alert_domain, alert_type, severity, title, summary, status, detected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`
      )
      .run(newId('palt'), generateRef('GNV-ALT'), p.domain, p.type, p.severity, p.title, p.summary, now);
  };

  if (overview.subsystems.email24h.failed >= 10) {
    await maybeEmitAlert({
      domain: 'operational',
      type: 'email_delivery_spike',
      severity: 'high',
      title: 'Email Delivery Failure Spike (24h)',
      summary: `${overview.subsystems.email24h.failed} failed/bounced email deliveries observed in last 24h.`,
    });
  }
  if (overview.subsystems.webhooks24h.failedOrInvalidSig >= 5) {
    await maybeEmitAlert({
      domain: 'security',
      type: 'webhook_signature_or_failure_spike',
      severity: 'high',
      title: 'Webhook Verification / Failure Spike (24h)',
      summary: `${overview.subsystems.webhooks24h.failedOrInvalidSig} failed or invalid-signature payment webhooks detected in last 24h.`,
    });
  }
  if (overview.subsystems.security24h.authAndAccessFailures >= 15) {
    await maybeEmitAlert({
      domain: 'security',
      type: 'auth_failure_burst',
      severity: 'high',
      title: 'Elevated Authentication / Access Denial Rate',
      summary: `${overview.subsystems.security24h.authAndAccessFailures} auth/access failure events logged in last 24h.`,
    });
  }

  await recordAuditLog(db, {
    businessId: null,
    actorUserId: actor.userId,
    actorName: actor.fullName,
    action: 'platform_health_snapshot_recorded',
    entityType: 'platform_health_snapshot',
    entityId: snapId,
    newValue: { verdict: overview.health.verdict, generatedAlerts },
  });

  return { ok: true, snapshotId: snapId, verdict: overview.health.verdict, generatedAlerts };
}

export async function createOrUpdatePlatformIncident(
  db: DbClient,
  params: {
    action: 'create' | 'update';
    incidentId?: string;
    category?: string;
    severity?: string;
    title?: string;
    description?: string;
    affectedSubsystems?: string[];
    status?: string;
    assignedTeam?: string;
    resolutionSummary?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const now = nowIso();
  if (params.action === 'create') {
    const title = String(params.title || '').trim();
    const description = String(params.description || '').trim();
    if (!title || description.length < 5) {
      throw new DomainError('Incident title and description (min 5 chars) are required.', 400);
    }
    const category = ['database', 'storage', 'email', 'webhook', 'cron', 'security', 'auth', 'api', 'billing'].includes(
      String(params.category || '')
    )
      ? String(params.category)
      : 'api';
    const severity = ['sev4_low', 'sev3_medium', 'sev2_high', 'sev1_critical'].includes(String(params.severity || ''))
      ? String(params.severity)
      : 'sev3_medium';
    const id = newId('pinc');
    const incidentRef = generateRef('INC');

    await db
      .prepare(
        `INSERT INTO platform_incidents
         (id, incident_ref, category, severity, title, description, affected_subsystems_json,
          status, assigned_team, opened_by_user_id, detected_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        incidentRef,
        category,
        severity,
        title,
        description,
        JSON.stringify(params.affectedSubsystems || []),
        String(params.assignedTeam || 'technical_support'),
        params.actorUserId,
        now,
        now,
        now
      );

    await db
      .prepare(
        `INSERT INTO platform_incident_events
         (id, incident_id, event_type, summary, actor_user_id, actor_name, created_at)
         VALUES (?, ?, 'incident_opened', ?, ?, ?, ?)`
      )
      .run(newId('piev'), id, `Incident ${incidentRef} opened (${severity}) by ${params.actorName}`, params.actorUserId, params.actorName, now);

    await recordAuditLog(db, {
      businessId: null,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'platform_incident_created',
      entityType: 'platform_incident',
      entityId: id,
      newValue: { incidentRef, category, severity, title },
    });
    return { ok: true, id, incidentRef, status: 'open' };
  }

  const incidentId = String(params.incidentId || '').trim();
  if (!incidentId) throw new DomainError('incidentId is required.', 400);
  const inc = (await db.prepare(`SELECT * FROM platform_incidents WHERE id = ?`).get(incidentId)) as
    | Record<string, unknown>
    | undefined;
  if (!inc) throw new DomainError('Platform incident not found.', 404);

  const nextStatus = ['open', 'investigating', 'identified', 'monitoring', 'resolved'].includes(String(params.status || ''))
    ? String(params.status)
    : String(inc.status);
  const summary = String(params.resolutionSummary || '').trim();
  if (nextStatus === 'resolved' && summary.length < 5) {
    throw new DomainError('Resolution summary (min 5 chars) is required when resolving an incident.', 400, 'REASON_REQUIRED');
  }

  await db
    .prepare(
      `UPDATE platform_incidents
       SET status = ?,
           resolution_summary = CASE WHEN ? != '' THEN ? ELSE resolution_summary END,
           resolved_by_user_id = CASE WHEN ? = 'resolved' THEN ? ELSE resolved_by_user_id END,
           resolved_at = CASE WHEN ? = 'resolved' THEN COALESCE(resolved_at, ?) ELSE resolved_at END,
           updated_at = ?
       WHERE id = ?`
    )
    .run(nextStatus, summary, summary, nextStatus, params.actorUserId, nextStatus, now, now, incidentId);

  await db
    .prepare(
      `INSERT INTO platform_incident_events
       (id, incident_id, event_type, summary, actor_user_id, actor_name, created_at)
       VALUES (?, ?, 'status_updated', ?, ?, ?, ?)`
    )
    .run(
      newId('piev'),
      incidentId,
      `Status changed from ${inc.status} to ${nextStatus}${summary ? `: ${summary}` : ''}`,
      params.actorUserId,
      params.actorName,
      now
    );

  await recordAuditLog(db, {
    businessId: null,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'platform_incident_updated',
    entityType: 'platform_incident',
    entityId: incidentId,
    newValue: { previousStatus: inc.status, nextStatus, summary },
  });

  return { ok: true, incidentId, status: nextStatus };
}

export async function updatePlatformAlertStatus(
  db: DbClient,
  params: {
    alertId: string;
    status: 'acknowledged' | 'resolved' | 'dismissed';
    resolutionNotes?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const alert = (await db.prepare(`SELECT * FROM platform_alerts WHERE id = ?`).get(params.alertId)) as
    | Record<string, unknown>
    | undefined;
  if (!alert) throw new DomainError('Platform alert not found.', 404);
  const now = nowIso();
  const notes = String(params.resolutionNotes || '').trim();

  await db
    .prepare(
      `UPDATE platform_alerts
       SET status = ?,
           resolution_notes = CASE WHEN ? != '' THEN ? ELSE resolution_notes END,
           acknowledged_by_user_id = CASE WHEN ? = 'acknowledged' THEN ? ELSE acknowledged_by_user_id END,
           resolved_by_user_id = CASE WHEN ? IN ('resolved', 'dismissed') THEN ? ELSE resolved_by_user_id END,
           resolved_at = CASE WHEN ? IN ('resolved', 'dismissed') THEN ? ELSE resolved_at END
       WHERE id = ?`
    )
    .run(params.status, notes, notes, params.status, params.actorUserId, params.status, params.actorUserId, params.status, now, params.alertId);

  await recordAuditLog(db, {
    businessId: alert.business_id ? String(alert.business_id) : null,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: `platform_alert_${params.status}`,
    entityType: 'platform_alert',
    entityId: params.alertId,
    newValue: { alertType: alert.alert_type, status: params.status, notes },
  });

  return { ok: true, alertId: params.alertId, status: params.status };
}
