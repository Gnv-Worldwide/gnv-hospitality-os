import {
  getDb,
  newId,
  nowIso,
  withCustomerTransaction,
  withPlatformAdminTransaction,
  withRiderTransaction,
  withTenantTransaction,
  withTransaction,
  type DbClient,
} from '@/lib/db/client';
import { recordSystemAuthAuditLogRpc } from '@/lib/auth/pg-auth-rpc';
import { AuthError } from '@/lib/auth/errors';
import {
  assertBranchAccessOrAlert,
  getAuthorizedBranchIds,
  type AuthSession,
} from '@/lib/auth/session';
import { isCompanyWideManagementRole, isManagementRole } from '@/lib/auth/permissions';
import {
  getSpecialistScopedBusinessIds,
  PLATFORM_PERMISSIONS,
  type PlatformAuthority,
} from '@/lib/auth/platform-rbac';
import { createNotification, recordAuditLog } from '@/lib/domain/audit';
import {
  readSupportAttachmentBytes,
  storeValidatedSupportAttachment,
} from '@/lib/storage/media';
import { DomainError, generateRef } from '@/lib/utils/format';

export const STAGE3_TICKET_STATUSES = [
  'open',
  'assigned',
  'in_progress',
  'waiting_business',
  'waiting_user',
  'waiting_internal_review',
  'escalated',
  'resolved',
  'closed',
] as const;

export type SupportTicketStatus = (typeof STAGE3_TICKET_STATUSES)[number];
export type SupportTicketSeverity = 'low' | 'medium' | 'high' | 'critical';
export type SupportTicketPriority = 'low' | 'normal' | 'high' | 'urgent';
export type SupportIncidentClassification =
  | 'standard'
  | 'operational'
  | 'billing_dispute'
  | 'technical_incident'
  | 'fraud_suspected'
  | 'security_incident'
  | 'platform_risk'
  | 'emergency_override';

export const VALID_TICKET_CATEGORIES = new Set([
  'general',
  'technical',
  'billing',
  'onboarding',
  'verification',
  'operational',
  'delivery',
  'complaint',
  'fraud',
  'security',
]);

export const VALID_TICKET_SEVERITIES = new Set<SupportTicketSeverity>(['low', 'medium', 'high', 'critical']);
export const VALID_TICKET_PRIORITIES = new Set<SupportTicketPriority>(['low', 'normal', 'high', 'urgent']);
export const VALID_INCIDENT_CLASSIFICATIONS = new Set<SupportIncidentClassification>([
  'standard',
  'operational',
  'billing_dispute',
  'technical_incident',
  'fraud_suspected',
  'security_incident',
  'platform_risk',
  'emergency_override',
]);

const DEFAULT_SLA_RULES: Record<
  string,
  { firstResponseMinutes: number; resolutionMinutes: number; warningThresholdPct: number }
> = {
  low: { firstResponseMinutes: 480, resolutionMinutes: 2880, warningThresholdPct: 75 },
  medium: { firstResponseMinutes: 240, resolutionMinutes: 1440, warningThresholdPct: 75 },
  high: { firstResponseMinutes: 60, resolutionMinutes: 480, warningThresholdPct: 75 },
  critical: { firstResponseMinutes: 15, resolutionMinutes: 240, warningThresholdPct: 75 },
};

export function normalizeTicketStatusInput(raw: string): SupportTicketStatus {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'waiting_for_business') return 'waiting_business';
  if ((STAGE3_TICKET_STATUSES as readonly string[]).includes(clean)) {
    return clean as SupportTicketStatus;
  }
  throw new AuthError('Invalid ticket status', 400, 'INVALID_TICKET_STATUS');
}

export function normalizeCategory(raw: string | undefined): string {
  const clean = String(raw || 'general').trim().toLowerCase();
  return VALID_TICKET_CATEGORIES.has(clean) ? clean : 'general';
}

export function normalizePriority(raw: string | undefined): SupportTicketPriority {
  const clean = String(raw || 'normal').trim().toLowerCase() as SupportTicketPriority;
  return VALID_TICKET_PRIORITIES.has(clean) ? clean : 'normal';
}

export function normalizeSeverity(raw: string | undefined, priorityFallback: SupportTicketPriority): SupportTicketSeverity {
  const clean = String(raw || '').trim().toLowerCase() as SupportTicketSeverity;
  if (VALID_TICKET_SEVERITIES.has(clean)) return clean;
  if (priorityFallback === 'urgent') return 'critical';
  if (priorityFallback === 'high') return 'high';
  if (priorityFallback === 'low') return 'low';
  return 'medium';
}

export function deriveDefaultTicketRouting(
  category: string,
  priority: SupportTicketPriority,
  severityInput?: string
): {
  category: string;
  priority: SupportTicketPriority;
  severity: SupportTicketSeverity;
  targetRoleSlug: string;
  incidentClassification: SupportIncidentClassification;
} {
  const normCategory = normalizeCategory(category);
  const normPriority = normalizePriority(priority);
  const severity = normalizeSeverity(severityInput, normPriority);

  let targetRoleSlug = 'support_admin';
  let incidentClassification: SupportIncidentClassification = 'standard';

  if (normCategory === 'billing') {
    targetRoleSlug = 'billing_admin';
    incidentClassification = 'billing_dispute';
  } else if (normCategory === 'onboarding' || normCategory === 'verification' || normCategory === 'operational') {
    targetRoleSlug = 'operations_admin';
    incidentClassification = 'operational';
  } else if (normCategory === 'technical') {
    targetRoleSlug = 'technical_support';
    incidentClassification = 'technical_incident';
  } else if (normCategory === 'fraud') {
    targetRoleSlug = 'support_admin';
    incidentClassification = 'fraud_suspected';
  } else if (normCategory === 'security') {
    targetRoleSlug = 'support_admin';
    incidentClassification = 'security_incident';
  }

  return {
    category: normCategory,
    priority: normPriority,
    severity,
    targetRoleSlug,
    incidentClassification,
  };
}

export async function recordSupportTicketEvent(
  db: DbClient,
  params: {
    ticketId: string;
    businessId?: string | null;
    actorUserId?: string | null;
    actorName: string;
    actorRole: string;
    eventType: string;
    visibility?: 'ticket_parties' | 'internal_only';
    fromStatus?: string;
    toStatus?: string;
    summary: string;
    metadata?: unknown;
    createdAt?: string;
  }
): Promise<string> {
  const id = newId('tevt');
  await db
    .prepare(
      `INSERT INTO support_ticket_events (
         id, ticket_id, business_id, actor_user_id, actor_name, actor_role,
         event_type, visibility, from_status, to_status, summary, metadata_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.ticketId,
      params.businessId ?? null,
      params.actorUserId ?? null,
      params.actorName,
      params.actorRole,
      params.eventType,
      params.visibility || 'ticket_parties',
      params.fromStatus || '',
      params.toStatus || '',
      params.summary,
      params.metadata !== undefined ? JSON.stringify(params.metadata) : '{}',
      params.createdAt || nowIso()
    );
  return id;
}

export async function resolveSlaTargets(
  db: DbClient,
  category: string,
  severity: SupportTicketSeverity,
  refTimeMs = Date.now()
): Promise<{
  firstResponseMinutes: number;
  resolutionMinutes: number;
  warningThresholdPct: number;
  slaResponseDueAt: string;
  slaDueAt: string;
}> {
  const normCategory = normalizeCategory(category);
  const rows = (await db
    .prepare(
      `SELECT category, severity, first_response_minutes, resolution_minutes, warning_threshold_pct
       FROM support_sla_policies
       WHERE severity = ? AND category IN (?, 'default') AND is_active = 1`
    )
    .all(severity, normCategory)) as Array<{
    category: string;
    severity: string;
    first_response_minutes: number;
    resolution_minutes: number;
    warning_threshold_pct: number;
  }>;

  const exact = rows.find((r) => r.category === normCategory) || rows.find((r) => r.category === 'default');
  const fallback = DEFAULT_SLA_RULES[severity] || DEFAULT_SLA_RULES.medium;
  const firstResponseMinutes = Number(exact?.first_response_minutes || fallback.firstResponseMinutes);
  const resolutionMinutes = Number(exact?.resolution_minutes || fallback.resolutionMinutes);
  const warningThresholdPct = Number(exact?.warning_threshold_pct || fallback.warningThresholdPct);

  return {
    firstResponseMinutes,
    resolutionMinutes,
    warningThresholdPct,
    slaResponseDueAt: new Date(refTimeMs + firstResponseMinutes * 60_000).toISOString(),
    slaDueAt: new Date(refTimeMs + resolutionMinutes * 60_000).toISOString(),
  };
}

export async function listSupportSlaPolicies(db: DbClient) {
  return (await db
    .prepare(
      `SELECT * FROM support_sla_policies
       ORDER BY CASE WHEN category = 'default' THEN 0 ELSE 1 END, category ASC,
                CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END`
    )
    .all()) as Array<Record<string, unknown>>;
}

export async function upsertSupportSlaPolicy(
  db: DbClient,
  actor: PlatformAuthority,
  input: {
    category: string;
    severity: SupportTicketSeverity;
    firstResponseMinutes: number;
    resolutionMinutes: number;
    warningThresholdPct?: number;
  }
) {
  const category = String(input.category || 'default').trim().toLowerCase();
  if (!category || (category !== 'default' && !VALID_TICKET_CATEGORIES.has(category))) {
    throw new DomainError('Invalid SLA policy category', 400, 'INVALID_SLA_CATEGORY');
  }
  const severity = String(input.severity || 'medium').trim().toLowerCase() as SupportTicketSeverity;
  if (!VALID_TICKET_SEVERITIES.has(severity)) {
    throw new DomainError('Invalid SLA policy severity', 400, 'INVALID_SLA_SEVERITY');
  }
  const firstResp = Math.round(Number(input.firstResponseMinutes));
  const resolution = Math.round(Number(input.resolutionMinutes));
  const warningPct = Math.round(Number(input.warningThresholdPct ?? 75));
  if (!Number.isFinite(firstResp) || firstResp < 5 || !Number.isFinite(resolution) || resolution < 15) {
    throw new DomainError('Invalid SLA durations (min 5m response, 15m resolution)', 400, 'INVALID_SLA_DURATION');
  }
  if (resolution < firstResp) {
    throw new DomainError('Resolution target must be greater than or equal to first response target', 400, 'INVALID_SLA_DURATION');
  }
  if (!Number.isFinite(warningPct) || warningPct < 50 || warningPct > 95) {
    throw new DomainError('Warning threshold percentage must be between 50 and 95', 400, 'INVALID_SLA_THRESHOLD');
  }

  const now = nowIso();
  const id = newId('sla');
  await db
    .prepare(
      `INSERT INTO support_sla_policies (
         id, category, severity, first_response_minutes, resolution_minutes, warning_threshold_pct, is_active, updated_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT (category, severity) DO UPDATE SET
         first_response_minutes = EXCLUDED.first_response_minutes,
         resolution_minutes = EXCLUDED.resolution_minutes,
         warning_threshold_pct = EXCLUDED.warning_threshold_pct,
         is_active = 1,
         updated_by_user_id = EXCLUDED.updated_by_user_id,
         updated_at = EXCLUDED.updated_at`
    )
    .run(id, category, severity, firstResp, resolution, warningPct, actor.userId, now, now);

  await recordAuditLog(db, {
    businessId: null,
    actorUserId: actor.userId,
    actorName: actor.fullName,
    action: 'support_sla_policy_updated',
    entityType: 'support_sla_policy',
    entityId: `${category}:${severity}`,
    newValue: { category, severity, firstResponseMinutes: firstResp, resolutionMinutes: resolution, warningThresholdPct: warningPct },
  });

  return { ok: true, category, severity, firstResponseMinutes: firstResp, resolutionMinutes: resolution, warningThresholdPct: warningPct };
}

async function notifyResponsibleTeam(
  db: DbClient,
  params: {
    targetRoleSlug: string;
    teamSuperAdminId?: string | null;
    assignedToUserId?: string | null;
    excludeUserId?: string | null;
    notifyRoot?: boolean;
    category: string;
    title: string;
    message: string;
    linkUrl?: string;
  }
): Promise<number> {
  const notifiedIds = new Set<string>();
  const addTarget = async (userId: string, roleSlug: string, linkUrl: string) => {
    if (!userId || userId === params.excludeUserId || notifiedIds.has(userId)) return;
    notifiedIds.add(userId);
    await createNotification(db, {
      businessId: null,
      recipientUserId: userId,
      recipientRole: roleSlug,
      category: params.category,
      title: params.title,
      message: params.message,
      linkUrl,
    });
  };

  if (params.assignedToUserId) {
    const assignee = (await db
      .prepare(`SELECT id, platform_role FROM users WHERE id = ? AND is_active = 1 LIMIT 1`)
      .get(params.assignedToUserId)) as { id: string; platform_role: string } | undefined;
    if (assignee) {
      const link =
        assignee.platform_role === 'root_admin'
          ? '/root-control'
          : assignee.platform_role === 'super_admin'
          ? '/super-admin'
          : '/gnv-staff';
      await addTarget(assignee.id, assignee.platform_role || 'support_admin', link);
    }
  } else {
    const candidates = (await db
      .prepare(
        `SELECT u.id, u.platform_role, r.slug AS role_slug, p.managing_super_admin_id
         FROM users u
         LEFT JOIN platform_staff_profiles p ON p.user_id = u.id
         LEFT JOIN platform_roles r ON r.id = p.role_id
         WHERE u.portal_type = 'platform_admin'
           AND u.is_active = 1`
      )
      .all()) as Array<{
      id: string;
      platform_role: string;
      role_slug: string | null;
      managing_super_admin_id: string | null;
    }>;

    for (const c of candidates) {
      const effRole = c.role_slug || c.platform_role;
      if (effRole === 'root_admin') {
        if (params.notifyRoot) {
          await addTarget(c.id, 'root_admin', '/root-control');
        }
        continue;
      }
      if (params.teamSuperAdminId && c.id === params.teamSuperAdminId) {
        await addTarget(c.id, 'super_admin', '/super-admin');
        continue;
      }
      if (effRole === 'super_admin' && !params.teamSuperAdminId) {
        await addTarget(c.id, 'super_admin', '/super-admin');
        continue;
      }
      if (effRole === params.targetRoleSlug) {
        if (!params.teamSuperAdminId || c.managing_super_admin_id === params.teamSuperAdminId) {
          await addTarget(c.id, effRole, '/gnv-staff');
        }
      }
    }
  }

  if (params.teamSuperAdminId && params.assignedToUserId) {
    await addTarget(params.teamSuperAdminId, 'super_admin', '/super-admin');
  }

  if (params.notifyRoot) {
    const roots = (await db
      .prepare(`SELECT id FROM users WHERE portal_type = 'platform_admin' AND platform_role = 'root_admin' AND is_active = 1`)
      .all()) as Array<{ id: string }>;
    for (const r of roots) {
      await addTarget(r.id, 'root_admin', '/root-control');
    }
  }

  return notifiedIds.size;
}

export async function syncSupportSlaStatuses(db: DbClient): Promise<{ warningsTriggered: number; breachesTriggered: number }> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  let warningsTriggered = 0;
  let breachesTriggered = 0;

  const activeTickets = (await db
    .prepare(
      `SELECT id, ticket_ref, business_id, category, severity, subject, status, current_tier,
              assigned_to_user_id, team_super_admin_id, target_role_slug,
              created_at, last_reopened_at, sla_due_at, sla_response_due_at,
              sla_warning_notified_at, sla_breach_notified_at, incident_classification
       FROM support_tickets
       WHERE status NOT IN ('resolved', 'closed')
         AND sla_due_at IS NOT NULL
         AND (sla_breach_notified_at IS NULL OR sla_warning_notified_at IS NULL)`
    )
    .all()) as Array<Record<string, unknown>>;

  if (activeTickets.length === 0) {
    return { warningsTriggered: 0, breachesTriggered: 0 };
  }

  const policies = await listSupportSlaPolicies(db);
  const thresholdByKey = new Map<string, number>();
  for (const p of policies) {
    thresholdByKey.set(`${String(p.category)}:${String(p.severity)}`, Number(p.warning_threshold_pct || 75));
  }

  for (const t of activeTickets) {
    const ticketId = String(t.id);
    const dueMs = Date.parse(String(t.sla_due_at || ''));
    if (!Number.isFinite(dueMs)) continue;

    const startIso = String(t.last_reopened_at || t.created_at || now);
    const startMs = Date.parse(startIso);
    const category = normalizeCategory(String(t.category || 'general'));
    const severity = (VALID_TICKET_SEVERITIES.has(String(t.severity || '') as SupportTicketSeverity)
      ? String(t.severity)
      : 'medium') as SupportTicketSeverity;
    const warnPct =
      thresholdByKey.get(`${category}:${severity}`) ??
      thresholdByKey.get(`default:${severity}`) ??
      75;

    const totalMs = Math.max(60_000, dueMs - (Number.isFinite(startMs) ? startMs : nowMs - 60_000));
    const elapsedMs = nowMs - (Number.isFinite(startMs) ? startMs : nowMs);
    const elapsedPct = (elapsedMs / totalMs) * 100;
    const isCriticalOrRisk =
      severity === 'critical' ||
      String(t.incident_classification || '') === 'fraud_suspected' ||
      String(t.incident_classification || '') === 'security_incident' ||
      String(t.current_tier || '') === 'root_admin';

    if (nowMs >= dueMs && !t.sla_breach_notified_at) {
      const upd = await db
        .prepare(
          `UPDATE support_tickets
           SET sla_breach_notified_at = ?
           WHERE id = ? AND sla_breach_notified_at IS NULL`
        )
        .run(now, ticketId);
      if (upd.changes > 0) {
        breachesTriggered += 1;
        await notifyResponsibleTeam(db, {
          targetRoleSlug: String(t.target_role_slug || 'support_admin'),
          teamSuperAdminId: t.team_super_admin_id ? String(t.team_super_admin_id) : null,
          assignedToUserId: t.assigned_to_user_id ? String(t.assigned_to_user_id) : null,
          notifyRoot: isCriticalOrRisk || true,
          category: 'sla_breached',
          title: `SLA Breached: ${String(t.ticket_ref)}`,
          message: `Ticket "${String(t.subject)}" exceeded its resolution SLA target.`,
        });
        await recordSupportTicketEvent(db, {
          ticketId,
          businessId: t.business_id ? String(t.business_id) : null,
          actorUserId: null,
          actorName: 'SLA Monitor',
          actorRole: 'system',
          eventType: 'sla_breached',
          visibility: 'internal_only',
          fromStatus: String(t.status || ''),
          toStatus: String(t.status || ''),
          summary: `Resolution SLA breached (target was ${String(t.sla_due_at)})`,
          createdAt: now,
        });
      }
      continue;
    }

    if (elapsedPct >= warnPct && !t.sla_warning_notified_at && !t.sla_breach_notified_at) {
      const upd = await db
        .prepare(
          `UPDATE support_tickets
           SET sla_warning_notified_at = ?
           WHERE id = ? AND sla_warning_notified_at IS NULL AND sla_breach_notified_at IS NULL`
        )
        .run(now, ticketId);
      if (upd.changes > 0) {
        warningsTriggered += 1;
        await notifyResponsibleTeam(db, {
          targetRoleSlug: String(t.target_role_slug || 'support_admin'),
          teamSuperAdminId: t.team_super_admin_id ? String(t.team_super_admin_id) : null,
          assignedToUserId: t.assigned_to_user_id ? String(t.assigned_to_user_id) : null,
          notifyRoot: isCriticalOrRisk,
          category: 'sla_warning',
          title: `SLA Approaching: ${String(t.ticket_ref)}`,
          message: `Ticket "${String(t.subject)}" is at >=${warnPct}% of its resolution SLA window.`,
        });
        await recordSupportTicketEvent(db, {
          ticketId,
          businessId: t.business_id ? String(t.business_id) : null,
          actorUserId: null,
          actorName: 'SLA Monitor',
          actorRole: 'system',
          eventType: 'sla_warning',
          visibility: 'internal_only',
          fromStatus: String(t.status || ''),
          toStatus: String(t.status || ''),
          summary: `Resolution SLA approaching threshold (${Math.round(elapsedPct)}% elapsed)`,
          createdAt: now,
        });
      }
    }
  }

  return { warningsTriggered, breachesTriggered };
}

export function canPlatformCallerAccessTicket(
  caller: PlatformAuthority,
  ticket: Record<string, unknown>
): boolean {
  if (caller.isRootAdmin) return true;

  // Enforce assignedBusinessIds boundary for all restricted specialists and admins
  // before any assignee, team, tier, or role routing check can match.
  const scopedBusinessIds = getSpecialistScopedBusinessIds(caller);
  if (scopedBusinessIds) {
    const ticketBusinessId = ticket.business_id ? String(ticket.business_id).trim() : '';
    if (!ticketBusinessId || !scopedBusinessIds.includes(ticketBusinessId)) {
      return false;
    }
  }

  const teamSaId = ticket.team_super_admin_id ? String(ticket.team_super_admin_id) : null;
  const assignedTo = ticket.assigned_to_user_id ? String(ticket.assigned_to_user_id) : null;
  const currentTier = String(ticket.current_tier || 'support_admin');
  const category = normalizeCategory(String(ticket.category || 'general'));
  const targetRole = String(ticket.target_role_slug || '').trim() || deriveDefaultTicketRouting(category, 'normal').targetRoleSlug;

  if (caller.isSuperAdmin) {
    if (caller.canManageCrossTeam) return true;
    if (teamSaId && teamSaId !== caller.userId && assignedTo !== caller.userId) {
      return false;
    }
    return (
      teamSaId === caller.userId ||
      assignedTo === caller.userId ||
      (!teamSaId && !assignedTo && currentTier !== 'root_admin')
    );
  }

  // Level 3 specialist staff
  if (assignedTo === caller.userId) return true;
  if (teamSaId && caller.managingSuperAdminId && teamSaId !== caller.managingSuperAdminId) {
    return false;
  }
  if (teamSaId && !caller.managingSuperAdminId) {
    return false;
  }
  if (assignedTo && assignedTo !== caller.userId) {
    return false;
  }
  if (currentTier === 'root_admin' || currentTier === 'super_admin') {
    return false;
  }

  // Unassigned queue routing by specialist role domain
  if (caller.roleSlug === 'billing_admin') {
    return targetRole === 'billing_admin' || category === 'billing';
  }
  if (caller.roleSlug === 'operations_admin') {
    return (
      targetRole === 'operations_admin' ||
      category === 'onboarding' ||
      category === 'verification' ||
      category === 'operational'
    );
  }
  if (caller.roleSlug === 'technical_support') {
    return targetRole === 'technical_support' || category === 'technical';
  }
  // Support admin (or custom L3) handles routine complaints, general, delivery, fraud/security intake
  return targetRole === caller.roleSlug || targetRole === 'support_admin';
}

export async function runWithSessionTicketScope<T>(
  session: AuthSession,
  fn: (db: DbClient) => Promise<T>
): Promise<T> {
  const db = await getDb();
  if (db.dialect !== 'postgres') {
    return withTransaction(fn);
  }
  if (session.portalType === 'platform_admin') {
    return withPlatformAdminTransaction(session.userId, fn);
  }
  if (session.businessId) {
    return withTenantTransaction(session.businessId, fn);
  }
  if (session.customerId) {
    return withCustomerTransaction(session.userId, session.customerId, fn);
  }
  if (session.riderId) {
    return withRiderTransaction(session.userId, session.riderId, fn);
  }
  throw new AuthError('Support session scope could not be resolved safely.', 403, 'FORBIDDEN_PORTAL');
}

export function canBusinessSessionAccessTicket(
  session: AuthSession,
  ticket: Record<string, unknown>
): boolean {
  if (session.portalType === 'platform_admin') return true;
  const ticketUserId = String(ticket.user_id || '');
  const ticketBizId = ticket.business_id ? String(ticket.business_id) : null;
  const ticketBranchId = ticket.branch_id ? String(ticket.branch_id) : null;

  if (!session.businessId) {
    return ticketBizId === null && ticketUserId === session.userId;
  }
  if (ticketBizId !== session.businessId) {
    return false;
  }
  if (ticketUserId === session.userId) {
    return true;
  }
  if (!isManagementRole(session.role)) {
    return false;
  }
  if (isCompanyWideManagementRole(session)) {
    return true;
  }
  const authorizedBranches = getAuthorizedBranchIds(session);
  if (authorizedBranches === 'ALL') return true;
  return Boolean(ticketBranchId && authorizedBranches.has(ticketBranchId));
}

export async function getBusinessSupportWorkspace(db: DbClient, session: AuthSession) {
  const [articles, announcements] = await Promise.all([
    db
      .prepare(
        `SELECT id, slug, title, category, summary, body_markdown, audience, updated_at
         FROM knowledge_base_articles WHERE is_published = 1 ORDER BY category ASC, title ASC`
      )
      .all(),
    db
      .prepare(
        `SELECT id, title, message, severity, audience, starts_at, ends_at
         FROM platform_announcements WHERE is_active = 1 ORDER BY created_at DESC LIMIT 10`
      )
      .all(),
  ]);

  let tickets: Array<Record<string, unknown>> = [];
  let branches: Array<{ id: string; name: string; code: string; status: string }> = [];

  if (session && !session.mustChangePassword) {
    if (session.businessId) {
      const branchScope = getAuthorizedBranchIds(session);
      const allBranchRows = (await db
        .prepare(
          `SELECT id, name, code, COALESCE(status, 'active') AS status
           FROM branches
           WHERE business_id = ? AND COALESCE(status, 'active') != 'archived'
           ORDER BY is_primary DESC, name ASC`
        )
        .all(session.businessId)) as Array<{ id: string; name: string; code: string; status: string }>;

      branches =
        branchScope === 'ALL'
          ? allBranchRows
          : allBranchRows.filter((b) => branchScope.has(String(b.id)));
    }

    let rawTickets: Array<Record<string, unknown>> = [];
    if (session.businessId && isManagementRole(session.role)) {
      rawTickets = (await db
        .prepare(
          `SELECT t.*, b.name AS branch_name, asg.full_name AS assigned_to_name
           FROM support_tickets t
           LEFT JOIN branches b ON b.id = t.branch_id
           LEFT JOIN users asg ON asg.id = t.assigned_to_user_id
           WHERE t.business_id = ?
           ORDER BY t.updated_at DESC LIMIT 80`
        )
        .all(session.businessId)) as Array<Record<string, unknown>>;
    } else if (session.businessId) {
      rawTickets = (await db
        .prepare(
          `SELECT t.*, b.name AS branch_name, asg.full_name AS assigned_to_name
           FROM support_tickets t
           LEFT JOIN branches b ON b.id = t.branch_id
           LEFT JOIN users asg ON asg.id = t.assigned_to_user_id
           WHERE t.business_id = ? AND t.user_id = ?
           ORDER BY t.updated_at DESC LIMIT 80`
        )
        .all(session.businessId, session.userId)) as Array<Record<string, unknown>>;
    } else {
      rawTickets = (await db
        .prepare(
          `SELECT t.*, NULL AS branch_name, asg.full_name AS assigned_to_name
           FROM support_tickets t
           LEFT JOIN users asg ON asg.id = t.assigned_to_user_id
           WHERE t.user_id = ?
           ORDER BY t.updated_at DESC LIMIT 80`
        )
        .all(session.userId)) as Array<Record<string, unknown>>;
    }

    // Strict server-side branch filter & explicit public-safe projection (never expose internal fields)
    const allowedTickets = rawTickets.filter((t) => canBusinessSessionAccessTicket(session, t));

    if (allowedTickets.length > 0) {
      const ids = allowedTickets.map((t) => String(t.id));
      const ph = ids.map(() => '?').join(',');
      const [msgs, attachments, events] = await Promise.all([
        db
          .prepare(`SELECT id, ticket_id, sender_user_id, sender_name, sender_role, message, attachment_url, created_at FROM support_ticket_messages WHERE ticket_id IN (${ph}) ORDER BY created_at ASC`)
          .all(...ids) as Promise<Array<Record<string, unknown>>>,
        db
          .prepare(
            `SELECT id, ticket_id, message_id, file_name, mime_type, file_size_bytes, visibility, created_at
             FROM support_ticket_attachments
             WHERE ticket_id IN (${ph}) AND visibility = 'ticket_parties'
             ORDER BY created_at ASC`
          )
          .all(...ids) as Promise<Array<Record<string, unknown>>>,
        db
          .prepare(
            `SELECT id, ticket_id, actor_name, actor_role, event_type, from_status, to_status, summary, created_at
             FROM support_ticket_events
             WHERE ticket_id IN (${ph}) AND visibility = 'ticket_parties'
             ORDER BY created_at ASC`
          )
          .all(...ids) as Promise<Array<Record<string, unknown>>>,
      ]);

      const groupBy = (rows: Array<Record<string, unknown>>) => {
        const map = new Map<string, Array<Record<string, unknown>>>();
        for (const r of rows) {
          const k = String(r.ticket_id);
          const arr = map.get(k) || [];
          arr.push(r);
          map.set(k, arr);
        }
        return map;
      };

      const msgMap = groupBy(msgs);
      const attMap = groupBy(attachments);
      const evtMap = groupBy(events);

      tickets = allowedTickets.map((t) => {
        const id = String(t.id);
        return {
          id,
          ticket_ref: t.ticket_ref,
          business_id: t.business_id,
          branch_id: t.branch_id,
          branch_name: t.branch_name || null,
          user_id: t.user_id,
          portal_origin: t.portal_origin,
          category: t.category,
          priority: t.priority,
          severity: t.severity || 'medium',
          subject: t.subject,
          status: t.status,
          assigned_to_name: t.assigned_to_name || null,
          sla_response_due_at: t.sla_response_due_at || null,
          sla_due_at: t.sla_due_at || null,
          first_responded_at: t.first_responded_at || null,
          reopened_count: Number(t.reopened_count || 0),
          resolved_at: t.resolved_at || null,
          closed_at: t.closed_at || null,
          resolution_notes: t.resolution_notes || '',
          created_at: t.created_at,
          updated_at: t.updated_at,
          canReopen:
            String(t.status) === 'resolved' &&
            Number(t.reopened_count || 0) < 3 &&
            Number(t.is_emergency || 0) !== 1 &&
            String(t.incident_classification || '') !== 'emergency_override',
          messages: msgMap.get(id) || [],
          attachments: attMap.get(id) || [],
          events: evtMap.get(id) || [],
        };
      });
    }
  }

  return { articles, announcements, tickets, branches };
}

export async function createBusinessSupportTicket(
  tx: DbClient,
  session: AuthSession,
  input: {
    subject: string;
    message: string;
    category?: string;
    priority?: string;
    severity?: string;
    branchId?: string | null;
    clientTxId?: string | null;
    files?: Array<{ filename: string; mimeType: string; bytes: Buffer }>;
  }
) {
  const subject = String(input.subject || '').trim();
  const message = String(input.message || '').trim();
  if (!subject || subject.length < 3 || !message || message.length < 5) {
    throw new DomainError('Subject and detailed description (min 5 characters) are required', 400, 'INVALID_INPUT');
  }
  const clientTxId = input.clientTxId ? String(input.clientTxId).trim().slice(0, 120) : null;
  if (clientTxId) {
    const existing = (await tx
      .prepare(`SELECT id, ticket_ref FROM support_tickets WHERE user_id = ? AND client_tx_id = ? LIMIT 1`)
      .get(session.userId, clientTxId)) as { id: string; ticket_ref: string } | undefined;
    if (existing) {
      return {
        ok: true,
        id: existing.id,
        ticketRef: existing.ticket_ref,
        idempotentReplay: true,
        category: normalizeCategory(input.category),
        priority: normalizePriority(input.priority),
      };
    }
  }

  let resolvedBranchId: string | null = null;
  if (session.businessId) {
    const requestedBranch = input.branchId ? String(input.branchId).trim() : '';
    if (requestedBranch) {
      await assertBranchAccessOrAlert(session, requestedBranch, 'create support ticket', { tx });
      resolvedBranchId = requestedBranch;
    } else if (session.branchId) {
      resolvedBranchId = session.branchId;
    }
  }

  const routing = deriveDefaultTicketRouting(
    String(input.category || 'general'),
    normalizePriority(input.priority),
    input.severity
  );

  const now = nowIso();
  const nowMs = Date.parse(now);
  const sla = await resolveSlaTargets(tx, routing.category, routing.severity, nowMs);

  const ticketId = newId('tkt');
  const ticketRef = generateRef('SUP');
  const msgId = newId('smsg');
  const origin =
    session.portalType === 'customer'
      ? 'customer'
      : session.riderId
      ? 'rider'
      : session.portalType === 'ceo'
      ? 'business'
      : 'staff';

  await tx
    .prepare(
      `INSERT INTO support_tickets (
         id, ticket_ref, business_id, branch_id, user_id, portal_origin, category, priority, severity,
         target_role_slug, subject, status, current_tier, sla_response_due_at, sla_due_at,
         incident_classification, client_tx_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'support_admin', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ticketId,
      ticketRef,
      session.businessId || null,
      resolvedBranchId,
      session.userId,
      origin,
      routing.category,
      routing.priority,
      routing.severity,
      routing.targetRoleSlug,
      subject,
      sla.slaResponseDueAt,
      sla.slaDueAt,
      routing.incidentClassification,
      clientTxId,
      now,
      now
    );

  await tx
    .prepare(
      `INSERT INTO support_ticket_messages (id, ticket_id, sender_user_id, sender_name, sender_role, message, attachment_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?)`
    )
    .run(msgId, ticketId, session.userId, session.fullName, origin, message, now);

  const uploadedAttachments: Array<{ id: string; fileName: string; mimeType: string; fileSizeBytes: number }> = [];
  if (input.files && input.files.length > 0) {
    if (input.files.length > 5) {
      throw new DomainError('Maximum 5 attachments allowed per submission', 400, 'TOO_MANY_ATTACHMENTS');
    }
    const scopeId = session.businessId || 'platform';
    for (const file of input.files) {
      const stored = await storeValidatedSupportAttachment({
        bytes: file.bytes,
        declaredMime: file.mimeType,
        scopeId,
        userId: session.userId,
      });
      const attId = newId('satt');
      const safeName = (file.filename || stored.filename).replace(/[\\/\r\n\0]+/g, '_').slice(0, 140) || stored.filename;
      await tx
        .prepare(
          `INSERT INTO support_ticket_attachments (
             id, ticket_id, business_id, message_id, uploaded_by_user_id,
             file_name, mime_type, file_size_bytes, storage_path, storage_provider, visibility, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ticket_parties', ?)`
        )
        .run(
          attId,
          ticketId,
          session.businessId || null,
          msgId,
          session.userId,
          safeName,
          stored.mimeType,
          stored.sizeBytes,
          stored.storagePath,
          stored.provider,
          now
        );
      uploadedAttachments.push({
        id: attId,
        fileName: safeName,
        mimeType: stored.mimeType,
        fileSizeBytes: stored.sizeBytes,
      });
    }
  }

  await recordSupportTicketEvent(tx, {
    ticketId,
    businessId: session.businessId || null,
    actorUserId: session.userId,
    actorName: session.fullName,
    actorRole: session.role || origin,
    eventType: 'created',
    visibility: 'ticket_parties',
    fromStatus: '',
    toStatus: 'open',
    summary: `Ticket opened (${routing.category} / ${routing.severity})`,
    metadata: {
      ticketRef,
      branchId: resolvedBranchId,
      targetRoleSlug: routing.targetRoleSlug,
      slaDueAt: sla.slaDueAt,
      attachmentCount: uploadedAttachments.length,
    },
    createdAt: now,
  });

  if (session.businessId || session.portalType === 'platform_admin') {
    await recordAuditLog(tx, {
      businessId: session.businessId || null,
      branchId: resolvedBranchId,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'support_ticket_created',
      entityType: 'support_ticket',
      entityId: ticketId,
      newValue: {
        ticketRef,
        category: routing.category,
        priority: routing.priority,
        severity: routing.severity,
        targetRoleSlug: routing.targetRoleSlug,
      },
    });
  } else {
    await recordSystemAuthAuditLogRpc(tx, {
      branchId: resolvedBranchId,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'support_ticket_created',
      entityType: 'support_ticket',
      entityId: ticketId,
      newValue: {
        ticketRef,
        category: routing.category,
        priority: routing.priority,
        severity: routing.severity,
        targetRoleSlug: routing.targetRoleSlug,
      },
    });
  }

  await notifyResponsibleTeam(tx, {
    targetRoleSlug: routing.targetRoleSlug,
    notifyRoot: routing.severity === 'critical' || routing.category === 'fraud' || routing.category === 'security',
    category: 'support_ticket_created',
    title: `New ${routing.severity.toUpperCase()} Ticket (${ticketRef})`,
    message: `${session.fullName} opened "${subject}" (${routing.category}).`,
  });

  return {
    ok: true,
    id: ticketId,
    ticketRef,
    category: routing.category,
    priority: routing.priority,
    severity: routing.severity,
    attachments: uploadedAttachments,
    idempotentReplay: false,
  };
}

export async function replyBusinessSupportTicket(
  tx: DbClient,
  session: AuthSession,
  input: {
    ticketId: string;
    message: string;
    files?: Array<{ filename: string; mimeType: string; bytes: Buffer }>;
  }
) {
  const message = String(input.message || '').trim();
  if (!message && (!input.files || input.files.length === 0)) {
    throw new DomainError('Reply message or attachment is required', 400, 'EMPTY_MESSAGE');
  }

  const ticket = (await tx
    .prepare(`SELECT * FROM support_tickets WHERE id = ? LIMIT 1`)
    .get(input.ticketId)) as Record<string, unknown> | undefined;
  if (!ticket) throw new DomainError('Ticket not found', 404, 'TICKET_NOT_FOUND');

  if (!canBusinessSessionAccessTicket(session, ticket)) {
    throw new AuthError('Forbidden: You are not authorized to access this support ticket.', 403, 'FORBIDDEN_TICKET');
  }

  const currentStatus = String(ticket.status || 'open');
  if (currentStatus === 'closed') {
    throw new DomainError('Closed tickets cannot receive replies; open a new ticket if you need further assistance.', 409, 'TICKET_CLOSED');
  }

  const now = nowIso();
  const msgId = newId('smsg');
  const displayRole = session.portalType === 'platform_admin' ? 'GNV Support' : session.role || session.portalType;

  await tx
    .prepare(
      `INSERT INTO support_ticket_messages (id, ticket_id, sender_user_id, sender_name, sender_role, message, attachment_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?)`
    )
    .run(msgId, input.ticketId, session.userId, session.fullName, displayRole, message || '(See attached file)', now);

  if (input.files && input.files.length > 0) {
    if (input.files.length > 5) {
      throw new DomainError('Maximum 5 attachments allowed per reply', 400, 'TOO_MANY_ATTACHMENTS');
    }
    const scopeId = ticket.business_id ? String(ticket.business_id) : 'platform';
    for (const file of input.files) {
      const stored = await storeValidatedSupportAttachment({
        bytes: file.bytes,
        declaredMime: file.mimeType,
        scopeId,
        userId: session.userId,
      });
      const safeName = (file.filename || stored.filename).replace(/[\\/\r\n\0]+/g, '_').slice(0, 140) || stored.filename;
      await tx
        .prepare(
          `INSERT INTO support_ticket_attachments (
             id, ticket_id, business_id, message_id, uploaded_by_user_id,
             file_name, mime_type, file_size_bytes, storage_path, storage_provider, visibility, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ticket_parties', ?)`
        )
        .run(
          newId('satt'),
          input.ticketId,
          ticket.business_id ? String(ticket.business_id) : null,
          msgId,
          session.userId,
          safeName,
          stored.mimeType,
          stored.sizeBytes,
          stored.storagePath,
          stored.provider,
          now
        );
    }
  }

  let nextStatus = currentStatus;
  if (session.portalType !== 'platform_admin' && (currentStatus === 'waiting_business' || currentStatus === 'waiting_user')) {
    nextStatus = ticket.assigned_to_user_id ? 'in_progress' : 'open';
  }

  await tx
    .prepare(`UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ?`)
    .run(nextStatus, now, input.ticketId);

  await recordSupportTicketEvent(tx, {
    ticketId: input.ticketId,
    businessId: ticket.business_id ? String(ticket.business_id) : null,
    actorUserId: session.userId,
    actorName: session.fullName,
    actorRole: displayRole,
    eventType: 'reply_added',
    visibility: 'ticket_parties',
    fromStatus: currentStatus,
    toStatus: nextStatus,
    summary: `${session.fullName} replied on the ticket`,
    createdAt: now,
  });

  if (session.portalType !== 'platform_admin') {
    await notifyResponsibleTeam(tx, {
      targetRoleSlug: String(ticket.target_role_slug || 'support_admin'),
      teamSuperAdminId: ticket.team_super_admin_id ? String(ticket.team_super_admin_id) : null,
      assignedToUserId: ticket.assigned_to_user_id ? String(ticket.assigned_to_user_id) : null,
      excludeUserId: session.userId,
      category: 'support_ticket_reply',
      title: `Business Replied (${String(ticket.ticket_ref)})`,
      message: `${session.fullName} posted a new update on "${String(ticket.subject)}".`,
    });
  }

  return { ok: true, messageId: msgId, status: nextStatus };
}

export async function reopenBusinessSupportTicket(
  tx: DbClient,
  session: AuthSession,
  input: { ticketId: string; reason: string }
) {
  const reason = String(input.reason || '').trim();
  if (reason.length < 5) {
    throw new DomainError('A brief reason (minimum 5 characters) is required to reopen a resolved ticket', 400, 'REASON_REQUIRED');
  }

  const ticket = (await tx
    .prepare(`SELECT * FROM support_tickets WHERE id = ? LIMIT 1`)
    .get(input.ticketId)) as Record<string, unknown> | undefined;
  if (!ticket) throw new DomainError('Ticket not found', 404, 'TICKET_NOT_FOUND');

  if (!canBusinessSessionAccessTicket(session, ticket)) {
    throw new AuthError('Forbidden: You are not authorized to access this ticket.', 403, 'FORBIDDEN_TICKET');
  }

  const currentStatus = String(ticket.status || '');
  if (currentStatus === 'closed') {
    throw new AuthError('Closed tickets are locked by platform administration and cannot be self-reopened.', 403, 'TICKET_CLOSED_REOPEN_FORBIDDEN');
  }
  if (currentStatus !== 'resolved') {
    throw new DomainError('Only resolved tickets can be reopened.', 409, 'INVALID_REOPEN_STATE');
  }
  if (Number(ticket.is_emergency || 0) === 1 || String(ticket.incident_classification || '') === 'emergency_override') {
    throw new AuthError('Emergency or overridden cases can only be reopened by Root Admin.', 403, 'FORBIDDEN_REOPEN_POLICY');
  }
  const reopenedCount = Number(ticket.reopened_count || 0);
  if (reopenedCount >= 3) {
    throw new DomainError('This ticket has reached the maximum self-reopen limit (3). Please submit a new ticket.', 409, 'REOPEN_LIMIT_REACHED');
  }
  if (ticket.resolved_at) {
    const resolvedAgeDays = (Date.now() - Date.parse(String(ticket.resolved_at))) / (24 * 3600 * 1000);
    if (Number.isFinite(resolvedAgeDays) && resolvedAgeDays > 14) {
      throw new DomainError('Tickets resolved more than 14 days ago cannot be reopened; please open a new ticket.', 409, 'REOPEN_WINDOW_EXPIRED');
    }
  }

  const now = nowIso();
  const nextStatus = ticket.assigned_to_user_id ? 'in_progress' : 'open';
  const severity = (VALID_TICKET_SEVERITIES.has(String(ticket.severity || '') as SupportTicketSeverity)
    ? String(ticket.severity)
    : 'medium') as SupportTicketSeverity;
  const sla = await resolveSlaTargets(tx, String(ticket.category || 'general'), severity, Date.parse(now));

  await tx
    .prepare(
      `UPDATE support_tickets
       SET status = ?, reopened_count = COALESCE(reopened_count, 0) + 1, last_reopened_at = ?,
           resolved_at = NULL, resolved_by_user_id = NULL,
           sla_response_due_at = ?, sla_due_at = ?,
           sla_warning_notified_at = NULL, sla_breach_notified_at = NULL, updated_at = ?
       WHERE id = ?`
    )
    .run(nextStatus, now, sla.slaResponseDueAt, sla.slaDueAt, now, input.ticketId);

  await tx
    .prepare(
      `INSERT INTO support_ticket_messages (id, ticket_id, sender_user_id, sender_name, sender_role, message, attachment_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?)`
    )
    .run(
      newId('smsg'),
      input.ticketId,
      session.userId,
      session.fullName,
      session.role || session.portalType,
      `[Ticket Reopened] ${reason}`,
      now
    );

  await recordSupportTicketEvent(tx, {
    ticketId: input.ticketId,
    businessId: ticket.business_id ? String(ticket.business_id) : null,
    actorUserId: session.userId,
    actorName: session.fullName,
    actorRole: session.role || session.portalType,
    eventType: 'reopened',
    visibility: 'ticket_parties',
    fromStatus: currentStatus,
    toStatus: nextStatus,
    summary: `Ticket reopened by ${session.fullName}: ${reason}`,
    createdAt: now,
  });

  if (ticket.business_id || session.portalType === 'platform_admin') {
    await recordAuditLog(tx, {
      businessId: ticket.business_id ? String(ticket.business_id) : null,
      branchId: ticket.branch_id ? String(ticket.branch_id) : null,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'support_ticket_reopened',
      entityType: 'support_ticket',
      entityId: input.ticketId,
      newValue: { reason, reopenedCount: reopenedCount + 1 },
    });
  } else {
    await recordSystemAuthAuditLogRpc(tx, {
      branchId: ticket.branch_id ? String(ticket.branch_id) : null,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'support_ticket_reopened',
      entityType: 'support_ticket',
      entityId: input.ticketId,
      newValue: { reason, reopenedCount: reopenedCount + 1 },
    });
  }

  await notifyResponsibleTeam(tx, {
    targetRoleSlug: String(ticket.target_role_slug || 'support_admin'),
    teamSuperAdminId: ticket.team_super_admin_id ? String(ticket.team_super_admin_id) : null,
    assignedToUserId: ticket.assigned_to_user_id ? String(ticket.assigned_to_user_id) : null,
    excludeUserId: session.userId,
    category: 'support_ticket_reopened',
    title: `Ticket Reopened: ${String(ticket.ticket_ref)}`,
    message: `${session.fullName} reopened "${String(ticket.subject)}": ${reason}`,
  });

  return { ok: true, status: nextStatus, reopenedCount: reopenedCount + 1 };
}

export async function attachFileToTicket(
  tx: DbClient,
  caller: { session: AuthSession; platformAuthority?: PlatformAuthority | null },
  input: {
    ticketId: string;
    fileName: string;
    mimeType: string;
    bytes: Buffer;
    visibility?: 'ticket_parties' | 'internal_only';
    messageId?: string | null;
  }
) {
  const ticket = (await tx
    .prepare(`SELECT * FROM support_tickets WHERE id = ? LIMIT 1`)
    .get(input.ticketId)) as Record<string, unknown> | undefined;
  if (!ticket) throw new DomainError('Ticket not found', 404, 'TICKET_NOT_FOUND');

  const isPlatform = caller.session.portalType === 'platform_admin' && Boolean(caller.platformAuthority);
  if (isPlatform) {
    if (!canPlatformCallerAccessTicket(caller.platformAuthority!, ticket)) {
      throw new AuthError('Forbidden: Ticket is outside your authorized support scope.', 403, 'FORBIDDEN_CROSS_TEAM');
    }
  } else if (!canBusinessSessionAccessTicket(caller.session, ticket)) {
    throw new AuthError('Forbidden: You cannot upload attachments to this ticket.', 403, 'FORBIDDEN_TICKET');
  }

  const visibility: 'ticket_parties' | 'internal_only' =
    isPlatform && input.visibility === 'internal_only' ? 'internal_only' : 'ticket_parties';

  const scopeId = ticket.business_id ? String(ticket.business_id) : 'platform';
  const stored = await storeValidatedSupportAttachment({
    bytes: input.bytes,
    declaredMime: input.mimeType,
    scopeId,
    userId: caller.session.userId,
  });

  const now = nowIso();
  const attId = newId('satt');
  const safeName = (input.fileName || stored.filename).replace(/[\\/\r\n\0]+/g, '_').slice(0, 140) || stored.filename;

  await tx
    .prepare(
      `INSERT INTO support_ticket_attachments (
         id, ticket_id, business_id, message_id, uploaded_by_user_id,
         file_name, mime_type, file_size_bytes, storage_path, storage_provider, visibility, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      attId,
      input.ticketId,
      ticket.business_id ? String(ticket.business_id) : null,
      input.messageId || null,
      caller.session.userId,
      safeName,
      stored.mimeType,
      stored.sizeBytes,
      stored.storagePath,
      stored.provider,
      visibility,
      now
    );

  await recordSupportTicketEvent(tx, {
    ticketId: input.ticketId,
    businessId: ticket.business_id ? String(ticket.business_id) : null,
    actorUserId: caller.session.userId,
    actorName: caller.session.fullName,
    actorRole: caller.platformAuthority?.roleSlug || caller.session.role || caller.session.portalType,
    eventType: 'attachment_added',
    visibility,
    summary: `Uploaded attachment ${safeName} (${visibility === 'internal_only' ? 'internal evidence' : 'ticket attachment'})`,
    metadata: { attachmentId: attId, mimeType: stored.mimeType, sizeBytes: stored.sizeBytes },
    createdAt: now,
  });

  if (isPlatform || ticket.business_id) {
    await recordAuditLog(tx, {
      businessId: isPlatform ? null : (ticket.business_id ? String(ticket.business_id) : null),
      branchId: ticket.branch_id ? String(ticket.branch_id) : null,
      actorUserId: caller.session.userId,
      actorName: caller.session.fullName,
      action: 'support_attachment_uploaded',
      entityType: 'support_ticket_attachment',
      entityId: attId,
      newValue: { ticketId: input.ticketId, fileName: safeName, visibility },
    });
  } else {
    await recordSystemAuthAuditLogRpc(tx, {
      branchId: ticket.branch_id ? String(ticket.branch_id) : null,
      actorUserId: caller.session.userId,
      actorName: caller.session.fullName,
      action: 'support_attachment_uploaded',
      entityType: 'support_ticket_attachment',
      entityId: attId,
      newValue: { ticketId: input.ticketId, fileName: safeName, visibility },
    });
  }

  return {
    ok: true,
    attachment: {
      id: attId,
      ticket_id: input.ticketId,
      file_name: safeName,
      mime_type: stored.mimeType,
      file_size_bytes: stored.sizeBytes,
      visibility,
      created_at: now,
    },
  };
}

export async function authorizeAndReadSupportAttachment(
  tx: DbClient,
  caller: { session: AuthSession; platformAuthority?: PlatformAuthority | null },
  attachmentId: string
): Promise<{
  bytes: Buffer;
  mimeType: string;
  fileName: string;
  ticketId: string;
}> {
  const row = (await tx
    .prepare(
      `SELECT a.*, st.user_id AS ticket_user_id, st.business_id AS ticket_business_id,
              st.branch_id AS ticket_branch_id, st.current_tier, st.assigned_to_user_id,
              st.team_super_admin_id, st.category, st.target_role_slug
       FROM support_ticket_attachments a
       JOIN support_tickets st ON st.id = a.ticket_id
       WHERE a.id = ? LIMIT 1`
    )
    .get(attachmentId)) as Record<string, unknown> | undefined;

  if (!row) {
    throw new DomainError('Attachment not found', 404, 'ATTACHMENT_NOT_FOUND');
  }

  const isPlatform = caller.session.portalType === 'platform_admin' && Boolean(caller.platformAuthority);
  if (isPlatform) {
    if (!caller.platformAuthority!.isRootAdmin && !caller.platformAuthority!.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_VIEW)) {
      throw new AuthError('Missing permission to view support attachments', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
    }
    if (
      !canPlatformCallerAccessTicket(caller.platformAuthority!, {
        business_id: row.ticket_business_id,
        branch_id: row.ticket_branch_id,
        current_tier: row.current_tier,
        assigned_to_user_id: row.assigned_to_user_id,
        team_super_admin_id: row.team_super_admin_id,
        category: row.category,
        target_role_slug: row.target_role_slug,
      })
    ) {
      throw new AuthError('Forbidden: You are not authorized to access this attachment.', 403, 'FORBIDDEN_ATTACHMENT');
    }
  } else {
    if (String(row.visibility) === 'internal_only') {
      throw new AuthError('Forbidden: You are not authorized to access this attachment.', 403, 'FORBIDDEN_ATTACHMENT');
    }
    if (
      !canBusinessSessionAccessTicket(caller.session, {
        user_id: row.ticket_user_id,
        business_id: row.ticket_business_id,
        branch_id: row.ticket_branch_id,
      })
    ) {
      throw new AuthError('Forbidden: You are not authorized to access this attachment.', 403, 'FORBIDDEN_ATTACHMENT');
    }
  }

  const scopeId = row.ticket_business_id ? String(row.ticket_business_id) : 'platform';
  const fileObj = await readSupportAttachmentBytes(scopeId, String(row.storage_path || ''));
  if (!fileObj) {
    throw new DomainError('Stored attachment payload could not be located.', 404, 'ATTACHMENT_FILE_MISSING');
  }

  if (isPlatform || row.ticket_business_id) {
    await recordAuditLog(tx, {
      businessId: isPlatform ? null : (row.ticket_business_id ? String(row.ticket_business_id) : null),
      actorUserId: caller.session.userId,
      actorName: caller.session.fullName,
      action: 'support_attachment_downloaded',
      entityType: 'support_ticket_attachment',
      entityId: attachmentId,
      newValue: { ticketId: row.ticket_id, fileName: row.file_name },
    });
  } else {
    await recordSystemAuthAuditLogRpc(tx, {
      actorUserId: caller.session.userId,
      actorName: caller.session.fullName,
      action: 'support_attachment_downloaded',
      entityType: 'support_ticket_attachment',
      entityId: attachmentId,
      newValue: { ticketId: row.ticket_id, fileName: row.file_name },
    });
  }

  return {
    bytes: fileObj.bytes,
    mimeType: fileObj.mimeType,
    fileName: String(row.file_name || 'attachment'),
    ticketId: String(row.ticket_id),
  };
}
