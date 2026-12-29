import {
  getDb,
  newId,
  nowIso,
  withPlatformAdminTransaction,
  withTransaction,
  type DbClient,
} from '@/lib/db/client';
import { AuthError } from '@/lib/auth/errors';
import {
  assertBusinessInSpecialistScope,
  buildSqlBusinessScopeFilter,
  getSpecialistScopedBusinessIds,
  PLATFORM_PERMISSIONS,
  resolvePlatformAuthority,
  type PlatformAuthority,
} from '@/lib/auth/platform-rbac';
import { createNotification, recordAuditLog } from '@/lib/domain/audit';
import {
  activatePlatformFlutterwaveGateway,
  configurePlatformFlutterwaveCredentials,
  deactivatePlatformFlutterwaveGateway,
  getCentralizedGatewayControlState,
  validatePlatformFlutterwaveTestMode,
  verifyPlatformFlutterwaveReadiness,
} from '@/lib/payments/gateway-control';
import {
  canPlatformCallerAccessTicket,
  deriveDefaultTicketRouting,
  listSupportSlaPolicies,
  normalizeCategory,
  normalizePriority,
  normalizeSeverity,
  normalizeTicketStatusInput,
  recordSupportTicketEvent,
  resolveSlaTargets,
  syncSupportSlaStatuses,
  upsertSupportSlaPolicy,
  VALID_INCIDENT_CLASSIFICATIONS,
  type SupportIncidentClassification,
  type SupportTicketSeverity,
} from '@/lib/domain/support';
import { listPlatformRoles, listPlatformStaff, listPlatformStaffInvitations } from './platform-staff';
import { getBrandContactConfig } from '@/lib/config/brand-contact';

async function upsertBusinessRestrictionRecord(
  tx: DbClient,
  params: {
    businessId: string;
    state: string;
    reason: string;
    actorUserId: string;
    disablePublicListing?: boolean;
    disableNewTransactions?: boolean;
    disableStaffLogin?: boolean;
    fullLockdown?: boolean;
    restrictedModules?: string[];
    restrictedBranchIds?: string[];
    now: string;
  }
) {
  const isSuspended = params.state === 'suspended';
  const isRestrictedOrders = params.state === 'restricted_orders' || params.state === 'payouts_frozen';
  const disablePublic = params.disablePublicListing || isSuspended ? 1 : 0;
  const disableNewTx = params.disableNewTransactions || isSuspended || isRestrictedOrders || params.fullLockdown ? 1 : 0;
  const disableStaff = params.disableStaffLogin || isSuspended || params.fullLockdown ? 1 : 0;
  const fullLock = params.fullLockdown ? 1 : 0;
  const restrictedModulesJson = JSON.stringify(
    Array.isArray(params.restrictedModules) ? params.restrictedModules.slice(0, 30) : []
  );
  const restrictedBranchIdsJson = JSON.stringify(
    Array.isArray(params.restrictedBranchIds) ? params.restrictedBranchIds.slice(0, 50) : []
  );

  await tx
    .prepare(
      `INSERT INTO business_restrictions (
         business_id, disable_public_listing, disable_storefront, disable_qr_ordering,
         disable_customer_bookings, disable_new_transactions, disable_staff_login, full_lockdown,
         restricted_modules_json, restricted_branch_ids_json,
         reason, updated_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (business_id) DO UPDATE SET
         disable_public_listing = EXCLUDED.disable_public_listing,
         disable_storefront = EXCLUDED.disable_storefront,
         disable_qr_ordering = EXCLUDED.disable_qr_ordering,
         disable_customer_bookings = EXCLUDED.disable_customer_bookings,
         disable_new_transactions = EXCLUDED.disable_new_transactions,
         disable_staff_login = EXCLUDED.disable_staff_login,
         full_lockdown = EXCLUDED.full_lockdown,
         restricted_modules_json = EXCLUDED.restricted_modules_json,
         restricted_branch_ids_json = EXCLUDED.restricted_branch_ids_json,
         reason = EXCLUDED.reason,
         updated_by_user_id = EXCLUDED.updated_by_user_id,
         updated_at = EXCLUDED.updated_at`
    )
    .run(
      params.businessId,
      disablePublic,
      isSuspended || isRestrictedOrders ? 1 : 0,
      isSuspended || isRestrictedOrders ? 1 : 0,
      isSuspended || isRestrictedOrders ? 1 : 0,
      disableNewTx,
      disableStaff,
      fullLock,
      restrictedModulesJson,
      restrictedBranchIdsJson,
      params.reason,
      params.actorUserId,
      params.now,
      params.now
    );

  const nextBizStatus = isSuspended ? 'suspended' : 'restricted';
  await tx
    .prepare(
      `UPDATE businesses
       SET status = CASE WHEN status = 'archived' THEN status ELSE ? END,
           admin_status_reason = ?,
           admin_status_updated_by = ?,
           admin_status_updated_at = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .run(nextBizStatus, params.reason, params.actorUserId, params.now, params.now, params.businessId);
}

function runGovWrite<T>(actorUserId: string, fn: (tx: DbClient) => Promise<T>, dbOverride?: DbClient): Promise<T> {
  if (dbOverride) return fn(dbOverride);
  return getDb().then((db) =>
    db.dialect === 'postgres' ? withPlatformAdminTransaction(actorUserId, fn) : withTransaction(fn)
  );
}

async function notifyRootAdmins(
  tx: DbClient,
  params: { category: string; title: string; message: string; linkUrl?: string }
) {
  const roots = (await tx
    .prepare(
      `SELECT id FROM users WHERE portal_type = 'platform_admin' AND platform_role = 'root_admin' AND is_active = 1`
    )
    .all()) as Array<{ id: string }>;
  for (const r of roots) {
    await createNotification(tx, {
      businessId: null,
      recipientUserId: r.id,
      recipientRole: 'root_admin',
      category: params.category,
      title: params.title,
      message: params.message,
      linkUrl: params.linkUrl || '/root-control',
    });
  }
}

export async function getPlatformGovernanceWorkspace(db: DbClient, caller: PlatformAuthority) {
  const p = caller.permissionsSet;
  const canViewBusinesses = caller.isRootAdmin || p.has(PLATFORM_PERMISSIONS.BUSINESS_VIEW);
  const canViewStaff = caller.isRootAdmin || p.has(PLATFORM_PERMISSIONS.STAFF_VIEW);
  const canViewRoles = caller.isRootAdmin || p.has(PLATFORM_PERMISSIONS.ROLES_MANAGE) || p.has(PLATFORM_PERMISSIONS.STAFF_VIEW);
  const canViewInvites = caller.isRootAdmin || p.has(PLATFORM_PERMISSIONS.STAFF_INVITE) || p.has(PLATFORM_PERMISSIONS.STAFF_VIEW);
  const canViewTransfers = caller.isRootAdmin || p.has(PLATFORM_PERMISSIONS.STAFF_TRANSFER) || p.has(PLATFORM_PERMISSIONS.STAFF_MANAGE);
  const canViewTickets = caller.isRootAdmin || p.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_VIEW);
  const canViewAudit = caller.isRootAdmin || p.has(PLATFORM_PERMISSIONS.AUDIT_VIEW);
  const canViewSecurity =
    caller.isRootAdmin || p.has(PLATFORM_PERMISSIONS.FRAUD_INVESTIGATE) || p.has(PLATFORM_PERMISSIONS.AUDIT_VIEW);
  const canViewDeletion =
    caller.isRootAdmin ||
    p.has(PLATFORM_PERMISSIONS.BUSINESS_DELETE_REQUEST) ||
    p.has(PLATFORM_PERMISSIONS.BUSINESS_DELETE_APPROVE);
  const canViewRisk =
    caller.isRootAdmin ||
    p.has(PLATFORM_PERMISSIONS.FRAUD_FLAG) ||
    p.has(PLATFORM_PERMISSIONS.FRAUD_INVESTIGATE) ||
    p.has(PLATFORM_PERMISSIONS.COMPLIANCE_MANAGE) ||
    p.has(PLATFORM_PERMISSIONS.BUSINESS_VERIFY);
  const canViewSupportGrants =
    caller.isRootAdmin ||
    p.has(PLATFORM_PERMISSIONS.BUSINESS_SUPPORT_ACCESS) ||
    p.has(PLATFORM_PERMISSIONS.FRAUD_INVESTIGATE);
  const canRevokeSessions =
    caller.isRootAdmin || p.has(PLATFORM_PERMISSIONS.STAFF_SESSIONS_REVOKE) || p.has(PLATFORM_PERMISSIONS.STAFF_MANAGE);
  const canViewSettings = caller.isRootAdmin || p.has(PLATFORM_PERMISSIONS.PLATFORM_SETTINGS_MANAGE);
  const allowedBusinessIds = getSpecialistScopedBusinessIds(caller);
  const fBiz = buildSqlBusinessScopeFilter('b.id', allowedBusinessIds);
  const fPlainBiz = buildSqlBusinessScopeFilter('business_id', allowedBusinessIds);
  const fEscBiz = buildSqlBusinessScopeFilter('e.business_id', allowedBusinessIds);
  const fRiskBiz = buildSqlBusinessScopeFilter('r.business_id', allowedBusinessIds);
  const fCompBiz = buildSqlBusinessScopeFilter('c.business_id', allowedBusinessIds);
  const fRestrBiz = buildSqlBusinessScopeFilter('br.business_id', allowedBusinessIds);
  const fDelBiz = buildSqlBusinessScopeFilter('d.business_id', allowedBusinessIds);
  const fGrantBiz = buildSqlBusinessScopeFilter('g.business_id', allowedBusinessIds);

  let slaSyncStats = { warningsTriggered: 0, breachesTriggered: 0 };
  if (canViewTickets) {
    try {
      slaSyncStats = await syncSupportSlaStatuses(db);
    } catch {
      // Non-blocking SLA sweep if invoked inside read-only context
    }
  }

  const [
    staff,
    roles,
    invitations,
    transfers,
    businesses,
    tickets,
    escalations,
    auditLogs,
    securityLogs,
    riskAssessments,
    complianceCases,
    restrictions,
    deletionRequests,
    notifications,
    activeSessions,
    settingsRows,
    healthStats,
    slaPolicies,
    supportAccessGrants,
  ] = await Promise.all([
    canViewStaff ? listPlatformStaff(db, caller) : Promise.resolve([]),
    canViewRoles ? listPlatformRoles(db, caller) : Promise.resolve([]),
    canViewInvites ? listPlatformStaffInvitations(db, caller) : Promise.resolve([]),
    canViewTransfers
      ? db
          .prepare(
            `SELECT t.*,
                    u.full_name AS staff_name, u.email AS staff_email,
                    fsa.full_name AS from_super_admin_name, tsa.full_name AS to_super_admin_name,
                    actor.full_name AS transferred_by_name
             FROM platform_staff_team_transfers t
             JOIN users u ON u.id = t.staff_user_id
             LEFT JOIN users fsa ON fsa.id = t.from_super_admin_id
             LEFT JOIN users tsa ON tsa.id = t.to_super_admin_id
             LEFT JOIN users actor ON actor.id = t.transferred_by_user_id
             ORDER BY t.created_at DESC LIMIT 80`
          )
          .all()
      : Promise.resolve([]),
    canViewBusinesses
      ? db
          .prepare(
            `SELECT b.id, b.name, b.slug, b.category, b.currency, b.status,
                    b.verification_status, b.is_marketplace_published, b.created_at,
                    s.plan_code, s.status AS subscription_status, s.is_trial,
                    (SELECT COUNT(*) FROM branches br WHERE br.business_id = b.id AND COALESCE(br.status, 'active') != 'archived') AS branch_count,
                    (SELECT COUNT(*) FROM employees emp WHERE emp.business_id = b.id AND emp.status = 'active') AS employee_count
             FROM businesses b
             LEFT JOIN subscriptions s
               ON s.id = (SELECT s2.id FROM subscriptions s2 WHERE s2.business_id = b.id ORDER BY s2.created_at DESC LIMIT 1)
             WHERE 1 = 1 ${fBiz.clause}
             ORDER BY b.created_at DESC LIMIT 120`
          )
          .all(...fBiz.args)
      : Promise.resolve([]),
    canViewTickets
      ? db
          .prepare(
            `SELECT t.*,
                    b.name AS business_name,
                    u.full_name AS reporter_name, u.email AS reporter_email,
                    asg.full_name AS assigned_to_name, asg.platform_role AS assigned_to_role,
                    sa.full_name AS team_super_admin_name
             FROM support_tickets t
             LEFT JOIN businesses b ON b.id = t.business_id
             JOIN users u ON u.id = t.user_id
             LEFT JOIN users asg ON asg.id = t.assigned_to_user_id
             LEFT JOIN users sa ON sa.id = t.team_super_admin_id
             ORDER BY t.updated_at DESC LIMIT 120`
          )
          .all()
      : Promise.resolve([]),
    canViewTickets || caller.isRootAdmin
      ? db
          .prepare(
            `SELECT e.*,
                    t.ticket_ref, t.subject AS ticket_subject, t.priority AS ticket_priority, t.status AS ticket_status,
                    b.name AS business_name,
                    esc.full_name AS escalated_by_name, esc.platform_role AS escalated_by_role,
                    tgt.full_name AS target_user_name,
                    dec_u.full_name AS decided_by_name
             FROM support_ticket_escalations e
             JOIN support_tickets t ON t.id = e.ticket_id
             LEFT JOIN businesses b ON b.id = e.business_id
             LEFT JOIN users esc ON esc.id = e.escalated_by_user_id
             LEFT JOIN users tgt ON tgt.id = e.target_user_id
             LEFT JOIN users dec_u ON dec_u.id = e.decided_by_user_id
             WHERE 1 = 1 ${fEscBiz.clause}
             ORDER BY CASE WHEN e.decision_status = 'pending' THEN 0 ELSE 1 END, e.created_at DESC LIMIT 100`
          )
          .all(...fEscBiz.args)
      : Promise.resolve([]),
    canViewAudit
      ? allowedBusinessIds
        ? db
            .prepare(
              `SELECT id, business_id, actor_user_id, actor_name, action, entity_type, entity_id,
                      previous_value_json, new_value_json, ip_address, created_at
               FROM audit_logs
               WHERE 1 = 1 ${fPlainBiz.clause}
               ORDER BY created_at DESC LIMIT 150`
            )
            .all(...fPlainBiz.args)
        : db
            .prepare(
              `SELECT id, business_id, actor_user_id, actor_name, action, entity_type, entity_id,
                      previous_value_json, new_value_json, ip_address, created_at
               FROM audit_logs
               WHERE business_id IS NULL
               ORDER BY created_at DESC LIMIT 150`
            )
            .all()
      : Promise.resolve([]),
    canViewSecurity
      ? allowedBusinessIds
        ? db
            .prepare(
              `SELECT id, actor_user_id, actor_name, action, entity_type, entity_id, new_value_json, ip_address, created_at
               FROM audit_logs
               WHERE 1 = 1 ${fPlainBiz.clause}
                 AND (
                   action LIKE '%mfa%' OR action LIKE '%session%' OR action LIKE '%revoke%'
                   OR action LIKE '%suspend%' OR action LIKE '%deactivat%' OR action LIKE '%root%'
                   OR action LIKE '%escalat%' OR action LIKE '%restrict%' OR action LIKE '%deletion%'
                   OR action LIKE '%transfer%'
                 )
               ORDER BY created_at DESC LIMIT 100`
            )
            .all(...fPlainBiz.args)
        : db
            .prepare(
              `SELECT id, actor_user_id, actor_name, action, entity_type, entity_id, new_value_json, ip_address, created_at
               FROM audit_logs
               WHERE business_id IS NULL
                 AND (
                   action LIKE '%mfa%' OR action LIKE '%session%' OR action LIKE '%revoke%'
                   OR action LIKE '%suspend%' OR action LIKE '%deactivat%' OR action LIKE '%root%'
                   OR action LIKE '%escalat%' OR action LIKE '%restrict%' OR action LIKE '%deletion%'
                   OR action LIKE '%transfer%'
                 )
               ORDER BY created_at DESC LIMIT 100`
            )
            .all()
      : Promise.resolve([]),
    canViewRisk
      ? db
          .prepare(
            `SELECT r.*, b.name AS business_name, b.status AS business_status, u.full_name AS assessed_by_name
             FROM business_risk_assessments r
             JOIN businesses b ON b.id = r.business_id
             LEFT JOIN users u ON u.id = r.last_assessed_by_user_id
             WHERE 1 = 1 ${fRiskBiz.clause}
             ORDER BY r.updated_at DESC LIMIT 100`
          )
          .all(...fRiskBiz.args)
      : Promise.resolve([]),
    canViewRisk
      ? db
          .prepare(
            `SELECT c.*, b.name AS business_name
             FROM business_compliance_cases c
             JOIN businesses b ON b.id = c.business_id
             WHERE 1 = 1 ${fCompBiz.clause}
             ORDER BY c.updated_at DESC LIMIT 100`
          )
          .all(...fCompBiz.args)
      : Promise.resolve([]),
    canViewRisk || canViewBusinesses
      ? db
          .prepare(
            `SELECT br.*, b.name AS business_name, b.status AS business_status, u.full_name AS updated_by_name
             FROM business_restrictions br
             JOIN businesses b ON b.id = br.business_id
             LEFT JOIN users u ON u.id = br.updated_by_user_id
             WHERE 1 = 1 ${fRestrBiz.clause}
             ORDER BY br.updated_at DESC LIMIT 100`
          )
          .all(...fRestrBiz.args)
      : Promise.resolve([]),
    canViewDeletion
      ? db
          .prepare(
            `SELECT d.*, b.name AS business_name, req_u.full_name AS requested_by_name, rev_u.full_name AS reviewed_by_name
             FROM business_deletion_requests d
             JOIN businesses b ON b.id = d.business_id
             LEFT JOIN users req_u ON req_u.id = d.requested_by_user_id
             LEFT JOIN users rev_u ON rev_u.id = d.reviewed_by_root_user_id
             WHERE 1 = 1 ${fDelBiz.clause}
             ORDER BY d.created_at DESC LIMIT 50`
          )
          .all(...fDelBiz.args)
      : Promise.resolve([]),
    db
      .prepare(
        `SELECT id, category, title, message, link_url, is_read, created_at
         FROM notifications
         WHERE recipient_user_id = ?
         ORDER BY created_at DESC LIMIT 60`
      )
      .all(caller.userId),
    canRevokeSessions
      ? db
          .prepare(
            `SELECT s.id, s.user_id, s.portal_scope, s.device_info, s.ip_address,
                    s.mfa_verified_at, s.last_active_at, s.created_at, s.expires_at,
                    u.full_name, u.email, u.platform_role, p.managing_super_admin_id
             FROM sessions s
             JOIN users u ON u.id = s.user_id
             LEFT JOIN platform_staff_profiles p ON p.user_id = u.id
             WHERE u.portal_type = 'platform_admin'
               AND s.revoked_at IS NULL
               AND s.expires_at > datetime('now')
             ORDER BY s.created_at DESC LIMIT 100`
          )
          .all()
      : Promise.resolve([]),
    canViewSettings
      ? db
          .prepare(
            `SELECT key, value_json, updated_at FROM platform_settings
             WHERE key IN ('gnv_billing_config', 'central_qr_domain', 'gnv_platform_ops_config')`
          )
          .all()
      : Promise.resolve([]),
    db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM businesses b WHERE COALESCE(status, 'active') != 'archived' ${fBiz.clause}) AS active_businesses,
           (SELECT COUNT(*) FROM businesses b WHERE status = 'archived' ${fBiz.clause}) AS archived_businesses,
           (SELECT COUNT(*) FROM businesses b WHERE status = 'suspended' ${fBiz.clause}) AS suspended_businesses,
           (SELECT COUNT(*) FROM subscriptions WHERE status = 'active' AND COALESCE(is_trial, 0) = 0 ${fPlainBiz.clause}) AS paid_subscriptions,
           (SELECT COUNT(*) FROM subscriptions WHERE status = 'active' AND COALESCE(is_trial, 0) = 1 ${fPlainBiz.clause}) AS active_trials,
           (SELECT COUNT(*) FROM support_tickets WHERE status NOT IN ('resolved', 'closed') ${fPlainBiz.clause}) AS open_tickets,
           (SELECT COUNT(*) FROM support_ticket_escalations WHERE decision_status = 'pending' ${fPlainBiz.clause}) AS pending_escalations,
           (SELECT COUNT(*) FROM business_deletion_requests WHERE status = 'pending_root_approval' ${fPlainBiz.clause}) AS pending_deletions`
      )
      .get(...fBiz.args, ...fBiz.args, ...fBiz.args, ...fPlainBiz.args, ...fPlainBiz.args, ...fPlainBiz.args, ...fPlainBiz.args, ...fPlainBiz.args),
    canViewTickets || canViewSettings ? listSupportSlaPolicies(db) : Promise.resolve([]),
    canViewSupportGrants
      ? db
          .prepare(
            `SELECT g.*, b.name AS business_name, st.full_name AS staff_name, app.full_name AS approved_by_name
             FROM support_access_grants g
             JOIN businesses b ON b.id = g.business_id
             JOIN users st ON st.id = g.staff_user_id
             LEFT JOIN users app ON app.id = g.approved_by_user_id
             WHERE 1 = 1 ${fGrantBiz.clause}
             ORDER BY g.created_at DESC LIMIT 80`
          )
          .all(...fGrantBiz.args)
      : Promise.resolve([]),
  ]);

  // Attach internal notes, public messages, attachments & immutable timeline cleanly to tickets when permitted
  let enrichedTickets = tickets as Array<Record<string, unknown>>;
  if (enrichedTickets.length > 0) {
    // Scope tickets strictly by Root, Super Admin team, L3 specialist role domain, and assigned businesses
    enrichedTickets = enrichedTickets.filter(
      (t) =>
        canPlatformCallerAccessTicket(caller, t) &&
        (!allowedBusinessIds || (t.business_id && allowedBusinessIds.includes(String(t.business_id))))
    );

    if (enrichedTickets.length > 0) {
      const ids = enrichedTickets.map((t) => String(t.id));
      const ph = ids.map(() => '?').join(',');
      const [msgs, notes, attachments, events] = await Promise.all([
        db
          .prepare(`SELECT * FROM support_ticket_messages WHERE ticket_id IN (${ph}) ORDER BY created_at ASC`)
          .all(...ids) as Promise<Array<Record<string, unknown>>>,
        db
          .prepare(`SELECT * FROM support_ticket_internal_notes WHERE ticket_id IN (${ph}) ORDER BY created_at ASC`)
          .all(...ids) as Promise<Array<Record<string, unknown>>>,
        db
          .prepare(
            `SELECT id, ticket_id, business_id, message_id, uploaded_by_user_id,
                    file_name, mime_type, file_size_bytes, visibility, created_at
             FROM support_ticket_attachments
             WHERE ticket_id IN (${ph})
             ORDER BY created_at ASC`
          )
          .all(...ids) as Promise<Array<Record<string, unknown>>>,
        db
          .prepare(`SELECT * FROM support_ticket_events WHERE ticket_id IN (${ph}) ORDER BY created_at ASC`)
          .all(...ids) as Promise<Array<Record<string, unknown>>>,
      ]);
      const groupByTicket = (rows: Array<Record<string, unknown>>) => {
        const map = new Map<string, Array<Record<string, unknown>>>();
        for (const r of rows) {
          const k = String(r.ticket_id);
          const arr = map.get(k) || [];
          arr.push(r);
          map.set(k, arr);
        }
        return map;
      };
      const msgMap = groupByTicket(msgs);
      const noteMap = groupByTicket(notes);
      const attMap = groupByTicket(attachments);
      const evtMap = groupByTicket(events);
      const nowMs = Date.now();
      enrichedTickets = enrichedTickets.map((t) => {
        const dueMs = t.sla_due_at ? Date.parse(String(t.sla_due_at)) : NaN;
        const isClosedOrResolved = String(t.status) === 'resolved' || String(t.status) === 'closed';
        const isSlaBreached = !isClosedOrResolved && Number.isFinite(dueMs) && nowMs > dueMs;
        return {
          ...t,
          isSlaBreached,
          messages: msgMap.get(String(t.id)) || [],
          internalNotes: noteMap.get(String(t.id)) || [],
          attachments: attMap.get(String(t.id)) || [],
          events: evtMap.get(String(t.id)) || [],
        };
      });
    }
  }

  const workloadMap = new Map<
    string,
    { userId: string; fullName: string; roleSlug: string; openCount: number; escalatedCount: number; breachedCount: number }
  >();
  for (const s of staff as Array<Record<string, unknown>>) {
    const uid = String(s.user_id || '');
    if (!uid) continue;
    workloadMap.set(uid, {
      userId: uid,
      fullName: String(s.full_name || ''),
      roleSlug: String(s.role_slug || ''),
      openCount: 0,
      escalatedCount: 0,
      breachedCount: 0,
    });
  }
  for (const t of enrichedTickets) {
    const assigneeId = t.assigned_to_user_id ? String(t.assigned_to_user_id) : '';
    if (!assigneeId) continue;
    const entry = workloadMap.get(assigneeId) || {
      userId: assigneeId,
      fullName: String(t.assigned_to_name || 'Assigned Staff'),
      roleSlug: String(t.assigned_to_role || ''),
      openCount: 0,
      escalatedCount: 0,
      breachedCount: 0,
    };
    const st = String(t.status || '');
    if (st !== 'resolved' && st !== 'closed') {
      entry.openCount += 1;
      if (st === 'escalated') entry.escalatedCount += 1;
      if (t.isSlaBreached) entry.breachedCount += 1;
    }
    workloadMap.set(assigneeId, entry);
  }
  const teamWorkloads = Array.from(workloadMap.values());

  const scopedSessions = (activeSessions as Array<Record<string, unknown>>).filter((s) => {
    if (caller.isRootAdmin) return true;
    if (String(s.user_id) === caller.userId) return true;
    if (caller.isSuperAdmin) {
      return (
        s.platform_role !== 'root_admin' &&
        (caller.canManageCrossTeam || s.managing_super_admin_id === caller.userId)
      );
    }
    return false;
  });

  const scopedEscalations = (escalations as Array<Record<string, unknown>>).filter((e) => {
    if (caller.isRootAdmin) return true;
    if (caller.isSuperAdmin) {
      return (
        (e.to_tier === 'super_admin' && !e.target_user_id) ||
        e.escalated_by_user_id === caller.userId ||
        e.target_user_id === caller.userId ||
        caller.canManageCrossTeam
      );
    }
    return e.escalated_by_user_id === caller.userId || e.target_user_id === caller.userId;
  });

  const settingsMap: Record<string, Record<string, unknown>> = {};
  for (const r of settingsRows as Array<{ key: string; value_json: string }>) {
    try {
      settingsMap[r.key] = JSON.parse(r.value_json);
    } catch {
      settingsMap[r.key] = {};
    }
  }

  const brand = getBrandContactConfig();

  return {
    authority: {
      userId: caller.userId,
      fullName: caller.fullName,
      email: caller.email,
      roleSlug: caller.roleSlug,
      roleName: caller.roleName,
      hierarchyLevel: caller.hierarchyLevel,
      department: caller.department,
      jobTitle: caller.jobTitle,
      permissions: caller.permissions,
      isRootAdmin: caller.isRootAdmin,
      isSuperAdmin: caller.isSuperAdmin,
    },
    stats: healthStats || {},
    staff,
    roles,
    invitations,
    transfers,
    businesses,
    tickets: enrichedTickets,
    escalations: scopedEscalations,
    auditLogs,
    securityLogs,
    riskAssessments,
    complianceCases,
    restrictions,
    deletionRequests,
    notifications,
    activeSessions: scopedSessions,
    slaPolicies,
    teamWorkloads,
    slaSyncStats,
    platformSettings: canViewSettings
      ? {
          billingConfig: settingsMap.gnv_billing_config || {},
          centralQrDomain: settingsMap.central_qr_domain || {},
          opsConfig: settingsMap.gnv_platform_ops_config || {
            supportEmail: brand.supportEmail,
            supportPhone: brand.phone,
            maintenanceBanner: '',
            enforceStrictVerification: true,
          },
          gatewayControl: await getCentralizedGatewayControlState(db),
        }
      : null,
  };
}

export async function executePlatformTicketAction(
  caller: PlatformAuthority,
  input: {
    action:
      | 'assign'
      | 'reassign_cross_team'
      | 'update_status'
      | 'update_triage'
      | 'add_internal_note'
      | 'reply'
      | 'escalate'
      | 'reopen'
      | 'emergency_intervene';
    ticketId: string;
    assigneeUserId?: string;
    targetSuperAdminId?: string | null;
    status?: string;
    resolutionNotes?: string;
    priority?: string;
    severity?: string;
    incidentClassification?: string;
    category?: string;
    awaitingBusiness?: boolean;
    note?: string;
    message?: string;
    toTier?: 'support_admin' | 'super_admin' | 'root_admin';
    targetUserId?: string | null;
    reason?: string;
    recommendedAction?: string;
    actionsTaken?: string;
    restrictBusinessState?: string;
    applyBusinessLockdown?: boolean;
    riskLevel?: string;
  },
  dbOverride?: DbClient
) {
  if (!input.ticketId) {
    throw new AuthError('ticketId is required', 400, 'INVALID_TICKET');
  }

  return runGovWrite(
    caller.userId,
    async (tx) => {
      const ticket = (await tx
        .prepare(`SELECT * FROM support_tickets WHERE id = ? LIMIT 1`)
        .get(input.ticketId)) as Record<string, unknown> | undefined;
      if (!ticket) {
        throw new AuthError('Support ticket not found', 404, 'TICKET_NOT_FOUND');
      }
      if (!canPlatformCallerAccessTicket(caller, ticket)) {
        throw new AuthError('Cannot access or modify a support ticket outside your authorized team or domain', 403, 'FORBIDDEN_CROSS_TEAM');
      }

      const now = nowIso();
      const ticketBizId = ticket.business_id ? String(ticket.business_id) : null;
      const prevStatus = String(ticket.status || 'open');

      if (input.action === 'assign' || input.action === 'reassign_cross_team') {
        const isCrossTeamReassign = input.action === 'reassign_cross_team';
        if (isCrossTeamReassign && !caller.isRootAdmin) {
          throw new AuthError('Cross-team case reassignment requires Root Admin authority', 403, 'FORBIDDEN_ROOT_ONLY');
        }
        if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_ASSIGN)) {
          throw new AuthError('Missing permission to assign support tickets', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        if (!caller.isRootAdmin && String(ticket.current_tier || '') === 'root_admin') {
          throw new AuthError('Root Admin escalated cases cannot be reassigned by lower tiers', 403, 'FORBIDDEN_ROOT_ONLY');
        }
        const assigneeId = String(input.assigneeUserId || '').trim();
        if (!assigneeId && !isCrossTeamReassign) {
          throw new AuthError('assigneeUserId is required', 400, 'INVALID_ASSIGNEE');
        }
        if (isCrossTeamReassign && String(input.reason || '').trim().length < 5) {
          throw new AuthError('Cross-team reassignment reason (min 5 characters) is required', 400, 'REASON_REQUIRED');
        }

        let assignee: PlatformAuthority | null = null;
        if (assigneeId) {
          assignee = await resolvePlatformAuthority(tx, assigneeId, { inPlatformTx: true });
          if (assignee.accountStatus !== 'active') {
            throw new AuthError('Assignee must be an active GNV employee', 400, 'INACTIVE_ASSIGNEE');
          }
          if (!isCrossTeamReassign && !caller.isRootAdmin) {
            if (assignee.hierarchyLevel === 1) {
              throw new AuthError('Cannot directly assign tickets to Root Admin; use Escalate instead', 403, 'FORBIDDEN_ROOT_TARGET');
            }
            if (caller.isSuperAdmin && !caller.canManageCrossTeam) {
              if (assignee.userId !== caller.userId && assignee.managingSuperAdminId !== caller.userId) {
                throw new AuthError('Cannot assign tickets outside your supervised team', 403, 'FORBIDDEN_CROSS_TEAM');
              }
            } else if (!caller.isSuperAdmin) {
              if (
                assignee.userId !== caller.userId &&
                caller.managingSuperAdminId &&
                assignee.managingSuperAdminId !== caller.managingSuperAdminId
              ) {
                throw new AuthError('Cannot assign tickets outside your supervised team', 403, 'FORBIDDEN_CROSS_TEAM');
              }
            }
          }
        }

        const requestedTargetSa = input.targetSuperAdminId ? String(input.targetSuperAdminId).trim() : null;
        const nextTier = assignee
          ? assignee.hierarchyLevel === 1
            ? 'root_admin'
            : assignee.hierarchyLevel === 2
            ? 'super_admin'
            : 'support_admin'
          : requestedTargetSa
          ? 'super_admin'
          : String(ticket.current_tier || 'support_admin');

        const teamSa = isCrossTeamReassign
          ? requestedTargetSa ||
            (assignee
              ? assignee.hierarchyLevel === 2
                ? assignee.userId
                : assignee.managingSuperAdminId
              : null)
          : assignee
          ? assignee.hierarchyLevel === 2
            ? assignee.userId
            : assignee.managingSuperAdminId || (ticket.team_super_admin_id ? String(ticket.team_super_admin_id) : null)
          : ticket.team_super_admin_id
          ? String(ticket.team_super_admin_id)
          : null;

        const nextStatus = prevStatus === 'open' ? 'assigned' : prevStatus;

        await tx
          .prepare(
            `UPDATE support_tickets
             SET assigned_to_user_id = ?, team_super_admin_id = ?, current_tier = ?,
                 status = ?, first_responded_at = COALESCE(first_responded_at, ?), updated_at = ?
             WHERE id = ?`
          )
          .run(assignee ? assignee.userId : null, teamSa, nextTier, nextStatus, now, now, input.ticketId);

        if (assignee) {
          await createNotification(tx, {
            businessId: null,
            recipientUserId: assignee.userId,
            recipientRole: assignee.roleSlug,
            category: 'support_ticket',
            title: `Ticket Assigned: ${String(ticket.ticket_ref)}`,
            message: `${caller.fullName} assigned "${String(ticket.subject)}" to you.`,
            linkUrl: assignee.hierarchyLevel === 1 ? '/root-control' : assignee.hierarchyLevel === 2 ? '/super-admin' : '/gnv-staff',
          });
        }
        if (isCrossTeamReassign && teamSa && (!assignee || teamSa !== assignee.userId)) {
          await createNotification(tx, {
            businessId: null,
            recipientUserId: teamSa,
            recipientRole: 'super_admin',
            category: 'support_ticket_reassigned',
            title: `Case Reassigned to Your Team (${String(ticket.ticket_ref)})`,
            message: `Root Admin reassigned "${String(ticket.subject)}": ${String(input.reason)}`,
            linkUrl: '/super-admin',
          });
        }

        await recordSupportTicketEvent(tx, {
          ticketId: input.ticketId,
          businessId: ticketBizId,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          actorRole: caller.roleSlug,
          eventType: isCrossTeamReassign ? 'reassigned' : 'assigned',
          visibility: 'ticket_parties',
          fromStatus: prevStatus,
          toStatus: nextStatus,
          summary: isCrossTeamReassign
            ? `Case reassigned across team by ${caller.fullName}: ${String(input.reason)}`
            : `Assigned to ${assignee?.fullName || 'team queue'}`,
          metadata: { assigneeUserId: assignee?.userId || null, teamSuperAdminId: teamSa, currentTier: nextTier },
          createdAt: now,
        });

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: isCrossTeamReassign ? 'support_ticket_reassigned_cross_team' : 'support_ticket_assigned',
          entityType: 'support_ticket',
          entityId: input.ticketId,
          newValue: { assigneeUserId: assignee?.userId || null, teamSuperAdminId: teamSa, currentTier: nextTier, reason: input.reason || '' },
        });
        return { ok: true, assignedToUserId: assignee?.userId || null, teamSuperAdminId: teamSa, currentTier: nextTier, status: nextStatus };
      }

      if (input.action === 'update_status') {
        if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_RESOLVE)) {
          throw new AuthError('Missing permission to update support ticket status', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        if (!caller.isRootAdmin && (String(ticket.current_tier || '') === 'root_admin' || Number(ticket.is_emergency || 0) === 1)) {
          throw new AuthError('Root-tier or emergency intervention cases require Root Admin authority', 403, 'FORBIDDEN_ROOT_ONLY');
        }
        const nextStatus = normalizeTicketStatusInput(String(input.status || ''));
        if (nextStatus === 'escalated' && !caller.isRootAdmin) {
          throw new AuthError('Use escalate action with reason to escalate a ticket', 400, 'USE_ESCALATE_ACTION');
        }
        const isResolved = nextStatus === 'resolved';
        const isClosed = nextStatus === 'closed';
        const resolutionNotes = input.resolutionNotes ? String(input.resolutionNotes).trim() : null;

        await tx
          .prepare(
            `UPDATE support_tickets
             SET status = ?,
                 resolution_notes = COALESCE(?, resolution_notes),
                 first_responded_at = COALESCE(first_responded_at, ?),
                 resolved_at = CASE WHEN ? = 1 OR ? = 1 THEN COALESCE(resolved_at, ?) ELSE NULL END,
                 resolved_by_user_id = CASE WHEN ? = 1 OR ? = 1 THEN COALESCE(resolved_by_user_id, ?) ELSE NULL END,
                 closed_at = CASE WHEN ? = 1 THEN COALESCE(closed_at, ?) ELSE NULL END,
                 closed_by_user_id = CASE WHEN ? = 1 THEN COALESCE(closed_by_user_id, ?) ELSE NULL END,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(
            nextStatus,
            resolutionNotes,
            now,
            isResolved ? 1 : 0,
            isClosed ? 1 : 0,
            now,
            isResolved ? 1 : 0,
            isClosed ? 1 : 0,
            caller.userId,
            isClosed ? 1 : 0,
            now,
            isClosed ? 1 : 0,
            caller.userId,
            now,
            input.ticketId
          );

        await recordSupportTicketEvent(tx, {
          ticketId: input.ticketId,
          businessId: ticketBizId,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          actorRole: caller.roleSlug,
          eventType: isClosed ? 'closed' : isResolved ? 'resolved' : 'status_changed',
          visibility: 'ticket_parties',
          fromStatus: prevStatus,
          toStatus: nextStatus,
          summary: `Status updated from ${prevStatus} to ${nextStatus}`,
          createdAt: now,
        });

        if (ticket.user_id && (isResolved || isClosed || nextStatus === 'waiting_business' || nextStatus === 'waiting_user')) {
          await createNotification(tx, {
            businessId: ticketBizId,
            recipientUserId: String(ticket.user_id),
            recipientRole: 'ceo',
            category: `support_ticket_${nextStatus}`,
            title:
              isResolved || isClosed
                ? `Ticket ${nextStatus === 'closed' ? 'Closed' : 'Resolved'}: ${String(ticket.ticket_ref)}`
                : `Action Needed on Ticket ${String(ticket.ticket_ref)}`,
            message:
              isResolved || isClosed
                ? `Your ticket "${String(ticket.subject)}" was marked ${nextStatus}.`
                : `Support is waiting for your business response on "${String(ticket.subject)}".`,
            linkUrl: '/support',
          });
        }

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'support_ticket_status_updated',
          entityType: 'support_ticket',
          entityId: input.ticketId,
          previousValue: { status: prevStatus },
          newValue: { status: nextStatus },
        });
        return { ok: true, status: nextStatus };
      }

      if (input.action === 'update_triage') {
        if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_RESOLVE)) {
          throw new AuthError('Missing permission to update ticket severity or triage', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        const nextPriority = input.priority ? normalizePriority(input.priority) : (String(ticket.priority || 'normal') as ReturnType<typeof normalizePriority>);
        const nextSeverity = input.severity
          ? normalizeSeverity(input.severity, nextPriority)
          : ((ticket.severity ? String(ticket.severity) : 'medium') as SupportTicketSeverity);
        const nextCategory = input.category ? normalizeCategory(input.category) : String(ticket.category || 'general');
        const routing = deriveDefaultTicketRouting(nextCategory, nextPriority, nextSeverity);
        const nextClass =
          input.incidentClassification && VALID_INCIDENT_CLASSIFICATIONS.has(input.incidentClassification as SupportIncidentClassification)
            ? (input.incidentClassification as SupportIncidentClassification)
            : ((ticket.incident_classification ? String(ticket.incident_classification) : routing.incidentClassification) as SupportIncidentClassification);

        const createdMs = Date.parse(String(ticket.last_reopened_at || ticket.created_at || now));
        const sla = await resolveSlaTargets(tx, nextCategory, nextSeverity, Number.isFinite(createdMs) ? createdMs : Date.now());

        await tx
          .prepare(
            `UPDATE support_tickets
             SET category = ?, priority = ?, severity = ?, target_role_slug = ?,
                 incident_classification = ?, sla_response_due_at = ?, sla_due_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(nextCategory, nextPriority, nextSeverity, routing.targetRoleSlug, nextClass, sla.slaResponseDueAt, sla.slaDueAt, now, input.ticketId);

        await recordSupportTicketEvent(tx, {
          ticketId: input.ticketId,
          businessId: ticketBizId,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          actorRole: caller.roleSlug,
          eventType: 'severity_changed',
          visibility: 'ticket_parties',
          fromStatus: prevStatus,
          toStatus: prevStatus,
          summary: `Triage updated: category=${nextCategory}, priority=${nextPriority}, severity=${nextSeverity}, classification=${nextClass}`,
          createdAt: now,
        });

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'support_ticket_triage_updated',
          entityType: 'support_ticket',
          entityId: input.ticketId,
          newValue: { category: nextCategory, priority: nextPriority, severity: nextSeverity, incidentClassification: nextClass },
        });
        return { ok: true, category: nextCategory, priority: nextPriority, severity: nextSeverity, incidentClassification: nextClass };
      }

      if (input.action === 'add_internal_note') {
        if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_VIEW)) {
          throw new AuthError('Missing permission to add internal ticket notes', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        const note = String(input.note || '').trim();
        if (!note) throw new AuthError('Internal note cannot be empty', 400, 'EMPTY_NOTE');
        const id = newId('snote');
        await tx
          .prepare(
            `INSERT INTO support_ticket_internal_notes (id, ticket_id, author_user_id, author_name, author_role, note, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(id, input.ticketId, caller.userId, caller.fullName, caller.roleSlug, note, now);

        await recordSupportTicketEvent(tx, {
          ticketId: input.ticketId,
          businessId: ticketBizId,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          actorRole: caller.roleSlug,
          eventType: 'internal_note_added',
          visibility: 'internal_only',
          fromStatus: prevStatus,
          toStatus: prevStatus,
          summary: `Internal investigation note added by ${caller.fullName}`,
          createdAt: now,
        });

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'support_ticket_internal_note_added',
          entityType: 'support_ticket',
          entityId: input.ticketId,
          newValue: { noteId: id },
        });
        return { ok: true, noteId: id };
      }

      if (input.action === 'reply') {
        if (
          !caller.isRootAdmin &&
          !caller.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_RESOLVE) &&
          !caller.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_VIEW)
        ) {
          throw new AuthError('Missing permission to reply to support tickets', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        const msg = String(input.message || '').trim();
        if (!msg) throw new AuthError('Reply message is required', 400, 'EMPTY_MESSAGE');
        const id = newId('smsg');
        await tx
          .prepare(
            `INSERT INTO support_ticket_messages (id, ticket_id, sender_user_id, sender_name, sender_role, message, attachment_url, created_at)
             VALUES (?, ?, ?, ?, ?, ?, '', ?)`
          )
          .run(id, input.ticketId, caller.userId, caller.fullName, caller.roleSlug, msg, now);

        const nextStatus = input.awaitingBusiness
          ? 'waiting_business'
          : prevStatus === 'open' || prevStatus === 'assigned'
          ? 'in_progress'
          : prevStatus;

        await tx
          .prepare(
            `UPDATE support_tickets
             SET status = ?, first_responded_at = COALESCE(first_responded_at, ?), updated_at = ?
             WHERE id = ?`
          )
          .run(nextStatus, now, now, input.ticketId);

        await recordSupportTicketEvent(tx, {
          ticketId: input.ticketId,
          businessId: ticketBizId,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          actorRole: caller.roleSlug,
          eventType: 'reply_added',
          visibility: 'ticket_parties',
          fromStatus: prevStatus,
          toStatus: nextStatus,
          summary: `${caller.fullName} posted a support reply`,
          createdAt: now,
        });

        if (ticket.user_id) {
          await createNotification(tx, {
            businessId: ticketBizId,
            recipientUserId: String(ticket.user_id),
            recipientRole: 'ceo',
            category: 'support_ticket_reply',
            title: `Support Reply: ${String(ticket.ticket_ref)}`,
            message: `${caller.fullName} responded to "${String(ticket.subject)}".`,
            linkUrl: '/support',
          });
        }

        return { ok: true, messageId: id, status: nextStatus };
      }

      if (input.action === 'escalate') {
        if (
          !caller.isRootAdmin &&
          !caller.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_ESCALATE) &&
          !caller.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_ASSIGN)
        ) {
          throw new AuthError('Missing permission to escalate support cases', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        const reason = String(input.reason || '').trim();
        if (reason.length < 5) {
          throw new AuthError('Escalation reason (min 5 characters) is required', 400, 'REASON_REQUIRED');
        }
        const fromTier =
          caller.hierarchyLevel === 1
            ? 'root_admin'
            : caller.hierarchyLevel === 2
            ? 'super_admin'
            : 'support_admin';
        // Level 2 Super Admin escalates to root_admin; Level 3 can escalate to super_admin or root_admin
        const toTier =
          input.toTier === 'root_admin' || caller.hierarchyLevel === 2
            ? 'root_admin'
            : 'super_admin';

        const escId = newId('tesc');
        await tx
          .prepare(
            `INSERT INTO support_ticket_escalations (
               id, ticket_id, business_id, from_tier, to_tier, escalated_by_user_id, target_user_id,
               reason, investigation_notes, actions_taken, recommended_action, decision_status, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
          )
          .run(
            escId,
            input.ticketId,
            ticketBizId,
            fromTier,
            toTier,
            caller.userId,
            input.targetUserId ? String(input.targetUserId) : null,
            reason,
            String(input.note || '').trim(),
            String(input.actionsTaken || '').trim(),
            String(input.recommendedAction || '').trim(),
            now
          );

        await tx
          .prepare(
            `UPDATE support_tickets
             SET status = 'escalated', current_tier = ?, escalated_at = ?,
                 first_responded_at = COALESCE(first_responded_at, ?), updated_at = ?
             WHERE id = ?`
          )
          .run(toTier, now, now, now, input.ticketId);

        if (toTier === 'root_admin') {
          await notifyRootAdmins(tx, {
            category: 'escalation',
            title: `Escalated Case (${String(ticket.ticket_ref)})`,
            message: `${caller.fullName} escalated "${String(ticket.subject)}" to Root Admin: ${reason}`,
            linkUrl: '/root-control',
          });
        } else if (caller.managingSuperAdminId) {
          await createNotification(tx, {
            businessId: null,
            recipientUserId: caller.managingSuperAdminId,
            recipientRole: 'super_admin',
            category: 'escalation',
            title: `Team Escalation (${String(ticket.ticket_ref)})`,
            message: `${caller.fullName} escalated "${String(ticket.subject)}": ${reason}`,
            linkUrl: '/super-admin',
          });
        }

        await recordSupportTicketEvent(tx, {
          ticketId: input.ticketId,
          businessId: ticketBizId,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          actorRole: caller.roleSlug,
          eventType: 'escalated',
          visibility: 'ticket_parties',
          fromStatus: prevStatus,
          toStatus: 'escalated',
          summary: `Case escalated from ${fromTier} to ${toTier}`,
          metadata: { escalationId: escId, toTier },
          createdAt: now,
        });

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'support_ticket_escalated',
          entityType: 'support_ticket_escalation',
          entityId: escId,
          newValue: { ticketId: input.ticketId, fromTier, toTier, reason },
        });
        return { ok: true, escalationId: escId, toTier };
      }

      if (input.action === 'reopen') {
        if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.SUPPORT_TICKET_RESOLVE)) {
          throw new AuthError('Missing permission to reopen tickets', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        if (!caller.isRootAdmin && Number(ticket.is_emergency || 0) === 1) {
          throw new AuthError('Emergency cases can only be reopened by Root Admin', 403, 'FORBIDDEN_ROOT_ONLY');
        }
        const reason = String(input.reason || '').trim();
        if (reason.length < 5) {
          throw new AuthError('Reopen reason (min 5 characters) is required', 400, 'REASON_REQUIRED');
        }
        const nextStatus = ticket.assigned_to_user_id ? 'in_progress' : 'open';
        const severity = (ticket.severity ? String(ticket.severity) : 'medium') as SupportTicketSeverity;
        const sla = await resolveSlaTargets(tx, String(ticket.category || 'general'), severity, Date.parse(now));

        await tx
          .prepare(
            `UPDATE support_tickets
             SET status = ?, reopened_count = COALESCE(reopened_count, 0) + 1, last_reopened_at = ?,
                 resolved_at = NULL, resolved_by_user_id = NULL, closed_at = NULL, closed_by_user_id = NULL,
                 sla_response_due_at = ?, sla_due_at = ?,
                 sla_warning_notified_at = NULL, sla_breach_notified_at = NULL, updated_at = ?
             WHERE id = ?`
          )
          .run(nextStatus, now, sla.slaResponseDueAt, sla.slaDueAt, now, input.ticketId);

        await recordSupportTicketEvent(tx, {
          ticketId: input.ticketId,
          businessId: ticketBizId,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          actorRole: caller.roleSlug,
          eventType: 'reopened',
          visibility: 'ticket_parties',
          fromStatus: prevStatus,
          toStatus: nextStatus,
          summary: `Ticket reopened by ${caller.fullName}: ${reason}`,
          createdAt: now,
        });

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'support_ticket_reopened_admin',
          entityType: 'support_ticket',
          entityId: input.ticketId,
          newValue: { reason, nextStatus },
        });
        return { ok: true, status: nextStatus };
      }

      if (input.action === 'emergency_intervene') {
        if (!caller.isRootAdmin || !caller.permissionsSet.has(PLATFORM_PERMISSIONS.ROOT_OVERRIDE)) {
          throw new AuthError('Emergency case intervention requires Root Admin authority', 403, 'FORBIDDEN_ROOT_ONLY');
        }
        const reason = String(input.reason || '').trim();
        if (reason.length < 10) {
          throw new AuthError('Mandatory emergency intervention justification (min 10 characters) is required', 400, 'REASON_REQUIRED');
        }
        const classification =
          input.incidentClassification && VALID_INCIDENT_CLASSIFICATIONS.has(input.incidentClassification as SupportIncidentClassification)
            ? (input.incidentClassification as SupportIncidentClassification)
            : 'emergency_override';
        const severity: SupportTicketSeverity = input.severity
          ? normalizeSeverity(input.severity, 'urgent')
          : 'critical';
        const nextStatus = input.status ? normalizeTicketStatusInput(input.status) : 'escalated';

        // Subscription-independent Root override & incident seizure
        await tx
          .prepare(
            `UPDATE support_tickets
             SET is_emergency = 1,
                 bypass_subscription_restrictions = 1,
                 incident_classification = ?,
                 severity = ?,
                 priority = 'urgent',
                 current_tier = 'root_admin',
                 status = ?,
                 escalated_at = COALESCE(escalated_at, ?),
                 first_responded_at = COALESCE(first_responded_at, ?),
                 updated_at = ?
             WHERE id = ?`
          )
          .run(classification, severity, nextStatus, now, now, now, input.ticketId);

        const noteId = newId('snote');
        await tx
          .prepare(
            `INSERT INTO support_ticket_internal_notes (id, ticket_id, author_user_id, author_name, author_role, note, created_at)
             VALUES (?, ?, ?, ?, 'root_admin', ?, ?)`
          )
          .run(noteId, input.ticketId, caller.userId, caller.fullName, `[ROOT EMERGENCY INTERVENTION - ${classification}] ${reason}`, now);

        if (ticketBizId && input.riskLevel) {
          const riskLvl = ['normal', 'under_review', 'elevated_risk', 'high_risk', 'critical'].includes(input.riskLevel)
            ? input.riskLevel
            : 'critical';
          await tx
            .prepare(
              `INSERT INTO business_risk_assessments (business_id, risk_level, summary, last_assessed_by_user_id, last_assessed_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (business_id) DO UPDATE SET
                 risk_level = EXCLUDED.risk_level,
                 summary = EXCLUDED.summary,
                 last_assessed_by_user_id = EXCLUDED.last_assessed_by_user_id,
                 last_assessed_at = EXCLUDED.last_assessed_at,
                 updated_at = EXCLUDED.updated_at`
            )
            .run(ticketBizId, riskLvl, reason, caller.userId, now, now);
        }

        if (ticketBizId && input.restrictBusinessState) {
          const allowedRestrict = ['under_review', 'restricted_orders', 'payouts_frozen', 'module_restricted', 'branch_locked', 'suspended'];
          if (allowedRestrict.includes(input.restrictBusinessState)) {
            await upsertBusinessRestrictionRecord(tx, {
              businessId: ticketBizId,
              state: input.restrictBusinessState,
              reason,
              actorUserId: caller.userId,
              disablePublicListing: Boolean(input.applyBusinessLockdown),
              disableNewTransactions: Boolean(input.applyBusinessLockdown),
              disableStaffLogin: input.restrictBusinessState === 'suspended',
              fullLockdown: Boolean(input.applyBusinessLockdown),
              now,
            });
          }
        }

        await recordSupportTicketEvent(tx, {
          ticketId: input.ticketId,
          businessId: ticketBizId,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          actorRole: 'root_admin',
          eventType: 'root_override',
          visibility: 'internal_only',
          fromStatus: prevStatus,
          toStatus: nextStatus,
          summary: `Root Admin emergency intervention (${classification}): ${reason}`,
          metadata: {
            bypassSubscriptionRestrictions: true,
            restrictBusinessState: input.restrictBusinessState || null,
            riskLevel: input.riskLevel || null,
          },
          createdAt: now,
        });

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'root_emergency_case_intervention',
          entityType: 'support_ticket',
          entityId: input.ticketId,
          newValue: {
            classification,
            severity,
            status: nextStatus,
            reason,
            businessId: ticketBizId,
            bypassSubscriptionRestrictions: true,
          },
        });

        return {
          ok: true,
          isEmergency: true,
          bypassSubscriptionRestrictions: true,
          incidentClassification: classification,
          status: nextStatus,
          currentTier: 'root_admin',
        };
      }

      throw new AuthError('Unknown ticket action', 400, 'INVALID_ACTION');
    },
    dbOverride
  );
}

export async function executePlatformGovernanceAction(
  caller: PlatformAuthority,
  input: Record<string, unknown>,
  dbOverride?: DbClient
) {
  const action = String(input.action || '').trim();
  const now = nowIso();

  return runGovWrite(
    caller.userId,
    async (tx) => {
      if (action === 'mark_notifications_read') {
        if (input.notificationId) {
          await tx
            .prepare(`UPDATE notifications SET is_read = 1 WHERE id = ? AND recipient_user_id = ?`)
            .run(String(input.notificationId), caller.userId);
        } else {
          await tx
            .prepare(`UPDATE notifications SET is_read = 1 WHERE recipient_user_id = ?`)
            .run(caller.userId);
        }
        return { ok: true };
      }

      if (action === 'revoke_session') {
        if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.STAFF_SESSIONS_REVOKE)) {
          throw new AuthError('Missing permission to revoke staff sessions', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        const sessionId = String(input.sessionId || '').trim();
        if (!sessionId) throw new AuthError('sessionId is required', 400, 'INVALID_SESSION');

        const sessRow = (await tx
          .prepare(
            `SELECT s.id, s.user_id, u.portal_type, u.platform_role, p.managing_super_admin_id
             FROM sessions s
             JOIN users u ON u.id = s.user_id
             LEFT JOIN platform_staff_profiles p ON p.user_id = u.id
             WHERE s.id = ? LIMIT 1`
          )
          .get(sessionId)) as Record<string, unknown> | undefined;
        if (!sessRow || sessRow.portal_type !== 'platform_admin') {
          throw new AuthError('Platform session not found', 404, 'SESSION_NOT_FOUND');
        }
        if (!caller.isRootAdmin) {
          if (sessRow.platform_role === 'root_admin') {
            throw new AuthError('Cannot revoke Root Admin session', 403, 'FORBIDDEN_ROOT_TARGET');
          }
          if (
            String(sessRow.user_id) !== caller.userId &&
            !caller.canManageCrossTeam &&
            sessRow.managing_super_admin_id !== caller.userId
          ) {
            throw new AuthError('Cannot revoke session outside your team', 403, 'FORBIDDEN_CROSS_TEAM');
          }
        }
        await tx
          .prepare(`UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
          .run(now, sessionId);
        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'platform_staff_session_revoked',
          entityType: 'session',
          entityId: sessionId,
          newValue: { targetUserId: sessRow.user_id, reason: String(input.reason || 'Administrative revocation') },
        });
        return { ok: true, revokedSessionId: sessionId };
      }

      if (action === 'review_escalation') {
        if (!caller.isRootAdmin && !caller.isSuperAdmin) {
          throw new AuthError('Only Root Admin or Super Admin can review escalations', 403, 'FORBIDDEN_ESCALATION_DECISION');
        }
        const escalationId = String(input.escalationId || '').trim();
        const decisionStatus = String(input.decisionStatus || '').trim();
        if (!['approved', 'rejected', 'returned', 'overridden'].includes(decisionStatus)) {
          throw new AuthError('Invalid escalation decision', 400, 'INVALID_DECISION');
        }
        const esc = (await tx
          .prepare(`SELECT * FROM support_ticket_escalations WHERE id = ? LIMIT 1`)
          .get(escalationId)) as Record<string, unknown> | undefined;
        if (!esc) throw new AuthError('Escalation record not found', 404, 'NOT_FOUND');
        if (esc.business_id) {
          assertBusinessInSpecialistScope(caller, String(esc.business_id), 'review escalations for this business');
        }
        if (esc.to_tier === 'root_admin' && !caller.isRootAdmin) {
          throw new AuthError('Cases escalated to Root Admin can only be decided by Root Admin', 403, 'FORBIDDEN_ROOT_ONLY');
        }
        if (decisionStatus === 'overridden' && !caller.isRootAdmin) {
          throw new AuthError('System overrides require Root Admin authority', 403, 'FORBIDDEN_ROOT_ONLY');
        }

        const decisionNotes = String(input.decisionNotes || '').trim();
        await tx
          .prepare(
            `UPDATE support_ticket_escalations
             SET decision_status = ?, decision_notes = ?, decided_by_user_id = ?, decided_at = ?
             WHERE id = ?`
          )
          .run(decisionStatus, decisionNotes, caller.userId, now, escalationId);

        const nextTicketStatus = decisionStatus === 'returned' ? 'in_progress' : decisionStatus === 'approved' || decisionStatus === 'overridden' ? 'resolved' : 'waiting_internal_review';
        await tx
          .prepare(`UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ?`)
          .run(nextTicketStatus, now, String(esc.ticket_id));

        await recordSupportTicketEvent(tx, {
          ticketId: String(esc.ticket_id),
          businessId: esc.business_id ? String(esc.business_id) : null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          actorRole: caller.roleSlug,
          eventType: 'escalation_decided',
          visibility: 'internal_only',
          toStatus: nextTicketStatus,
          summary: `Escalation ${decisionStatus} by ${caller.fullName}${decisionNotes ? `: ${decisionNotes}` : ''}`,
          metadata: { escalationId, decisionStatus },
          createdAt: now,
        });

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: `escalation_${decisionStatus}`,
          entityType: 'support_ticket_escalation',
          entityId: escalationId,
          newValue: { decisionStatus, decisionNotes, ticketId: esc.ticket_id },
        });
        return { ok: true, escalationId, decisionStatus };
      }

      if (action === 'log_risk_assessment') {
        if (
          !caller.isRootAdmin &&
          !caller.permissionsSet.has(PLATFORM_PERMISSIONS.FRAUD_FLAG) &&
          !caller.permissionsSet.has(PLATFORM_PERMISSIONS.FRAUD_INVESTIGATE)
        ) {
          throw new AuthError('Missing permission to assess business fraud/risk', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        const businessId = String(input.businessId || '').trim();
        const riskLevel = String(input.riskLevel || 'under_review').trim();
        const summary = String(input.summary || '').trim();
        if (!businessId || !summary) throw new AuthError('businessId and summary are required', 400, 'INVALID_INPUT');
        assertBusinessInSpecialistScope(caller, businessId, 'assess fraud/risk for this business');
        if (!['normal', 'under_review', 'elevated_risk', 'high_risk', 'critical'].includes(riskLevel)) {
          throw new AuthError('Invalid risk level', 400, 'INVALID_RISK_LEVEL');
        }
        await tx
          .prepare(
            `INSERT INTO business_risk_assessments (business_id, risk_level, summary, last_assessed_by_user_id, last_assessed_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (business_id) DO UPDATE SET
               risk_level = EXCLUDED.risk_level,
               summary = EXCLUDED.summary,
               last_assessed_by_user_id = EXCLUDED.last_assessed_by_user_id,
               last_assessed_at = EXCLUDED.last_assessed_at,
               updated_at = EXCLUDED.updated_at`
          )
          .run(businessId, riskLevel, summary, caller.userId, now, now);

        if (riskLevel === 'high_risk' || riskLevel === 'critical') {
          await notifyRootAdmins(tx, {
            category: 'security_risk',
            title: `Business Risk Alert (${riskLevel.toUpperCase()})`,
            message: `${caller.fullName} flagged business ${businessId}: ${summary}`,
            linkUrl: '/root-control',
          });
        }
        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'business_risk_assessed',
          entityType: 'business',
          entityId: businessId,
          newValue: { riskLevel, summary },
        });
        return { ok: true, businessId, riskLevel };
      }

      if (action === 'restrict_business' || action === 'lift_restriction') {
        const perm =
          action === 'restrict_business'
            ? PLATFORM_PERMISSIONS.BUSINESS_RESTRICT
            : PLATFORM_PERMISSIONS.BUSINESS_ACTIVATE;
        if (!caller.isRootAdmin && !caller.permissionsSet.has(perm)) {
          throw new AuthError('Missing permission to modify business restrictions', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        const businessId = String(input.businessId || '').trim();
        const reason = String(input.reason || '').trim();
        if (!businessId || reason.length < 3) throw new AuthError('businessId and reason required', 400, 'INVALID_INPUT');
        assertBusinessInSpecialistScope(caller, businessId, 'modify restrictions for this business');

        if (action === 'lift_restriction') {
          await tx
            .prepare(
              `UPDATE business_restrictions
               SET disable_public_listing = 0, disable_storefront = 0, disable_qr_ordering = 0,
                   disable_customer_bookings = 0, disable_new_transactions = 0,
                   disable_staff_login = 0, full_lockdown = 0, reason = ?, updated_by_user_id = ?, updated_at = ?
               WHERE business_id = ?`
            )
            .run(reason, caller.userId, now, businessId);
          await tx
            .prepare(`UPDATE businesses SET status = 'active', updated_at = ? WHERE id = ? AND status IN ('suspended', 'restricted')`)
            .run(now, businessId);
        } else {
          const state = String(input.restrictionState || 'module_restricted');
          if (!['under_review', 'restricted_orders', 'payouts_frozen', 'module_restricted', 'branch_locked', 'suspended', 'archived'].includes(state)) {
            throw new AuthError('Invalid restriction state', 400, 'INVALID_STATE');
          }
          await upsertBusinessRestrictionRecord(tx, {
            businessId,
            state,
            reason,
            actorUserId: caller.userId,
            disablePublicListing: Boolean(input.disableMarketplace),
            disableNewTransactions: Boolean(input.disableNewTransactions),
            disableStaffLogin: Boolean(input.disableStaffLogin),
            fullLockdown: Boolean(input.fullLockdown),
            restrictedModules: Array.isArray(input.restrictedModules) ? input.restrictedModules.map(String) : undefined,
            restrictedBranchIds: Array.isArray(input.restrictedBranchIds) ? input.restrictedBranchIds.map(String) : undefined,
            now,
          });
          if (Boolean(input.disableStaffLogin) || Boolean(input.fullLockdown) || state === 'suspended' || state === 'archived') {
            await tx
              .prepare(
                `UPDATE sessions
                 SET revoked_at = ?
                 WHERE revoked_at IS NULL
                   AND (
                     business_id = ?
                     OR user_id IN (SELECT user_id FROM employees WHERE business_id = ?)
                     OR user_id IN (SELECT user_id FROM riders WHERE business_id = ?)
                   )`
              )
              .run(now, businessId, businessId, businessId);
          }
        }

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: action === 'restrict_business' ? 'business_restricted' : 'business_restriction_lifted',
          entityType: 'business',
          entityId: businessId,
          newValue: { reason, restrictionState: input.restrictionState || 'none' },
        });
        return { ok: true, businessId };
      }

      if (action === 'request_business_deletion') {
        if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.BUSINESS_DELETE_REQUEST)) {
          throw new AuthError('Missing permission to request business deletion', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        const businessId = String(input.businessId || '').trim();
        const reason = String(input.reason || '').trim();
        if (!businessId || reason.length < 10) {
          throw new AuthError('businessId and detailed justification (min 10 chars) are required', 400, 'REASON_REQUIRED');
        }
        assertBusinessInSpecialistScope(caller, businessId, 'request deletion for this business');
        const id = newId('bdel');
        await tx
          .prepare(
            `INSERT INTO business_deletion_requests (id, business_id, requested_by_user_id, reason, has_blocking_records, status, created_at)
             VALUES (?, ?, ?, ?, 1, 'pending_root_approval', ?)`
          )
          .run(id, businessId, caller.userId, reason, now);

        await notifyRootAdmins(tx, {
          category: 'deletion_request',
          title: 'Permanent Deletion Approval Requested',
          message: `${caller.fullName} requested Root Admin review for deleting business ${businessId}: ${reason}`,
          linkUrl: '/root-control',
        });
        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'business_deletion_requested',
          entityType: 'business_deletion_request',
          entityId: id,
          newValue: { businessId, reason },
        });
        return { ok: true, requestId: id, status: 'pending_root_approval' };
      }

      if (action === 'decide_business_deletion') {
        if (!caller.isRootAdmin || !caller.permissionsSet.has(PLATFORM_PERMISSIONS.BUSINESS_DELETE_APPROVE)) {
          throw new AuthError('Only verified Root Admin can approve or reject permanent business deletion requests', 403, 'FORBIDDEN_ROOT_ONLY');
        }
        const requestId = String(input.requestId || '').trim();
        const decision = input.decision === 'approve' ? 'approved' : 'rejected';
        const reason = String(input.reason || '').trim();
        if (!requestId || reason.length < 5) {
          throw new AuthError('requestId and decision reason required', 400, 'INVALID_INPUT');
        }
        const reqRow = (await tx
          .prepare(`SELECT * FROM business_deletion_requests WHERE id = ? LIMIT 1`)
          .get(requestId)) as Record<string, unknown> | undefined;
        if (!reqRow) throw new AuthError('Deletion request not found', 404, 'NOT_FOUND');

        await tx
          .prepare(
            `UPDATE business_deletion_requests
             SET status = ?, reviewed_by_root_user_id = ?, decision_reason = ?, reviewed_at = ?
             WHERE id = ?`
          )
          .run(decision, caller.userId, reason, now, requestId);

        if (decision === 'approved') {
          await tx
            .prepare(`UPDATE businesses SET status = 'archived', is_marketplace_published = 0, admin_status_locked = 1, updated_at = ? WHERE id = ?`)
            .run(now, String(reqRow.business_id));
          await tx
            .prepare(
              `UPDATE sessions
               SET revoked_at = ?
               WHERE revoked_at IS NULL
                 AND (
                   business_id = ?
                   OR user_id IN (SELECT user_id FROM employees WHERE business_id = ?)
                   OR user_id IN (SELECT user_id FROM riders WHERE business_id = ?)
                 )`
            )
            .run(now, String(reqRow.business_id), String(reqRow.business_id), String(reqRow.business_id));
        }

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: `business_deletion_${decision}`,
          entityType: 'business_deletion_request',
          entityId: requestId,
          newValue: { businessId: reqRow.business_id, reason },
        });
        return { ok: true, requestId, status: decision };
      }

      if (action === 'update_platform_settings') {
        if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.PLATFORM_SETTINGS_MANAGE)) {
          throw new AuthError('Missing permission to update platform settings', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        const payload = {
          supportEmail: String(input.supportEmail || getBrandContactConfig().supportEmail).trim(),
          supportPhone: String(input.supportPhone || getBrandContactConfig().phone).trim(),
          maintenanceBanner: String(input.maintenanceBanner || '').trim(),
          enforceStrictVerification: Boolean(input.enforceStrictVerification ?? true),
          updatedAt: now,
        };
        await tx
          .prepare(
            `INSERT INTO platform_settings (key, value_json, updated_by_user_id, updated_at)
             VALUES ('gnv_platform_ops_config', ?, ?, ?)
             ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = EXCLUDED.updated_at`
          )
          .run(JSON.stringify(payload), caller.userId, now);

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'platform_ops_settings_updated',
          entityType: 'platform_settings',
          entityId: 'gnv_platform_ops_config',
          newValue: payload,
        });
        return { ok: true, settings: payload };
      }

      if (action === 'open_compliance_case' || action === 'update_compliance_case') {
        if (
          !caller.isRootAdmin &&
          !caller.permissionsSet.has(PLATFORM_PERMISSIONS.COMPLIANCE_MANAGE) &&
          !caller.permissionsSet.has(PLATFORM_PERMISSIONS.FRAUD_FLAG) &&
          !caller.permissionsSet.has(PLATFORM_PERMISSIONS.FRAUD_INVESTIGATE)
        ) {
          throw new AuthError('Missing permission to manage compliance cases', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }

        if (action === 'open_compliance_case') {
          const businessId = String(input.businessId || '').trim();
          const flagCategory = String(input.flagCategory || 'kyc_verification').trim();
          const riskLevel = String(input.riskLevel || 'under_review').trim();
          const summary = String(input.summary || '').trim();
          if (!businessId || summary.length < 5) {
            throw new AuthError('businessId and case summary (min 5 chars) are required', 400, 'INVALID_INPUT');
          }
          assertBusinessInSpecialistScope(caller, businessId, 'open compliance case for this business');
          if (!['normal', 'under_review', 'elevated_risk', 'high_risk', 'critical'].includes(riskLevel)) {
            throw new AuthError('Invalid risk level', 400, 'INVALID_RISK_LEVEL');
          }
          const id = newId('cmp');
          const caseRef = `CMP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
          await tx
            .prepare(
              `INSERT INTO business_compliance_cases
               (id, case_ref, business_id, ticket_id, flag_category, risk_level, status, summary, evidence_json,
                opened_by_user_id, assigned_to_user_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'open', ?, '[]', ?, ?, ?, ?)`
            )
            .run(
              id,
              caseRef,
              businessId,
              input.ticketId ? String(input.ticketId) : null,
              flagCategory,
              riskLevel,
              summary,
              caller.userId,
              input.assignedToUserId ? String(input.assignedToUserId) : caller.userId,
              now,
              now
            );

          await recordAuditLog(tx, {
            businessId: null,
            actorUserId: caller.userId,
            actorName: caller.fullName,
            action: 'compliance_case_opened',
            entityType: 'business_compliance_case',
            entityId: id,
            newValue: { caseRef, businessId, flagCategory, riskLevel, summary },
          });
          return { ok: true, caseId: id, caseRef, status: 'open' };
        }

        const caseId = String(input.caseId || '').trim();
        const status = String(input.status || 'investigating').trim();
        const findings = String(input.findings || '').trim();
        const decision = String(input.decision || '').trim();
        if (!caseId) throw new AuthError('caseId is required', 400, 'INVALID_INPUT');
        const existingCase = (await tx
          .prepare(`SELECT business_id FROM business_compliance_cases WHERE id = ? LIMIT 1`)
          .get(caseId)) as { business_id: string } | undefined;
        if (!existingCase) throw new AuthError('Compliance case not found', 404, 'NOT_FOUND');
        assertBusinessInSpecialistScope(caller, existingCase.business_id, 'update compliance case for this business');
        if (!['open', 'investigating', 'escalated_to_root', 'cleared', 'restricted', 'closed'].includes(status)) {
          throw new AuthError('Invalid compliance status', 400, 'INVALID_STATE');
        }
        const isTerminal = ['cleared', 'restricted', 'closed'].includes(status);
        await tx
          .prepare(
            `UPDATE business_compliance_cases
             SET status = ?,
                 findings = COALESCE(NULLIF(?, ''), findings),
                 decision = COALESCE(NULLIF(?, ''), decision),
                 decided_by_user_id = CASE WHEN ? = 1 THEN ? ELSE decided_by_user_id END,
                 decided_at = CASE WHEN ? = 1 THEN ? ELSE decided_at END,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(status, findings, decision, isTerminal ? 1 : 0, caller.userId, isTerminal ? 1 : 0, now, now, caseId);
        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'compliance_case_updated',
          entityType: 'business_compliance_case',
          entityId: caseId,
          newValue: { status, findings, decision },
        });
        return { ok: true, caseId, status };
      }

      if (action === 'grant_support_access' || action === 'revoke_support_access') {
        if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.BUSINESS_SUPPORT_ACCESS)) {
          throw new AuthError('Missing permission to manage temporary support access grants', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        if (action === 'revoke_support_access') {
          const grantId = String(input.grantId || '').trim();
          if (!grantId) throw new AuthError('grantId is required', 400, 'INVALID_INPUT');
          const grantRow = (await tx
            .prepare(`SELECT business_id FROM support_access_grants WHERE id = ? LIMIT 1`)
            .get(grantId)) as { business_id: string } | undefined;
          if (!grantRow) throw new AuthError('Support access grant not found', 404, 'NOT_FOUND');
          assertBusinessInSpecialistScope(caller, grantRow.business_id, 'revoke support access for this business');
          await tx
            .prepare(
              `UPDATE support_access_grants
               SET status = 'revoked', revoked_at = ?, revoked_by_user_id = ?
               WHERE id = ? AND status = 'active'`
            )
            .run(now, caller.userId, grantId);
          await recordAuditLog(tx, {
            businessId: null,
            actorUserId: caller.userId,
            actorName: caller.fullName,
            action: 'support_access_grant_revoked',
            entityType: 'support_access_grant',
            entityId: grantId,
          });
          return { ok: true, grantId, status: 'revoked' };
        }

        const businessId = String(input.businessId || '').trim();
        const ticketId = String(input.ticketId || '').trim();
        const staffUserId = String(input.staffUserId || caller.userId).trim();
        const accessScope = input.accessScope === 'config_support' ? 'config_support' : 'read_diagnostics';
        const allowSensitiveDocs = Boolean(input.allowSensitiveDocs) && (caller.isRootAdmin || caller.isSuperAdmin) ? 1 : 0;
        const reason = String(input.reason || '').trim();
        const durationMinutes = Math.min(240, Math.max(15, Number(input.durationMinutes || 60)));
        if (!businessId || !ticketId || reason.length < 5) {
          throw new AuthError('businessId, ticketId and justification reason (min 5 chars) are required', 400, 'INVALID_INPUT');
        }
        assertBusinessInSpecialistScope(caller, businessId, 'grant support access for this business');

        const tkt = (await tx
          .prepare(`SELECT id, business_id FROM support_tickets WHERE id = ? AND business_id = ?`)
          .get(ticketId, businessId)) as { id: string } | undefined;
        if (!tkt) throw new AuthError('Support ticket does not belong to target business', 400, 'TICKET_MISMATCH');

        const grantId = newId('sag');
        const expiresAt = new Date(Date.now() + durationMinutes * 60_000).toISOString();
        await tx
          .prepare(
            `INSERT INTO support_access_grants
             (id, business_id, ticket_id, staff_user_id, approved_by_user_id, access_scope, allow_sensitive_docs, reason, status, expires_at, owner_notified_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`
          )
          .run(grantId, businessId, ticketId, staffUserId, caller.userId, accessScope, allowSensitiveDocs, reason, expiresAt, now, now);

        const biz = (await tx.prepare(`SELECT owner_user_id FROM businesses WHERE id = ?`).get(businessId)) as
          | { owner_user_id?: string | null }
          | undefined;
        if (biz?.owner_user_id) {
          await tx
            .prepare(
              `INSERT INTO notifications
               (id, business_id, recipient_user_id, recipient_role, category, title, message, link_url, is_read, created_at)
               VALUES (?, ?, ?, 'ceo', 'security', 'Temporary Support Access Granted', ?, '/ceo?tab=settings', 0, ?)`
            )
            .run(
              newId('ntf'),
              businessId,
              biz.owner_user_id,
              `GNV support (${accessScope}) granted time-limited ticket access until ${expiresAt}: ${reason}`,
              now
            );
        }

        await recordAuditLog(tx, {
          businessId: null,
          actorUserId: caller.userId,
          actorName: caller.fullName,
          action: 'support_access_grant_issued',
          entityType: 'support_access_grant',
          entityId: grantId,
          newValue: { businessId, ticketId, staffUserId, accessScope, allowSensitiveDocs, expiresAt, reason },
        });
        return { ok: true, grantId, expiresAt, status: 'active' };
      }

      if (action === 'upsert_sla_policy') {
        if (!caller.isRootAdmin && !caller.permissionsSet.has(PLATFORM_PERMISSIONS.PLATFORM_SETTINGS_MANAGE)) {
          throw new AuthError('Missing permission to configure support SLA policies', 403, 'FORBIDDEN_PLATFORM_PERMISSION');
        }
        return upsertSupportSlaPolicy(tx, caller, {
          category: String(input.category || 'default'),
          severity: String(input.severity || 'medium') as SupportTicketSeverity,
          firstResponseMinutes: Number(input.firstResponseMinutes ?? 60),
          resolutionMinutes: Number(input.resolutionMinutes ?? 480),
          warningThresholdPct: input.warningThresholdPct !== undefined ? Number(input.warningThresholdPct) : 75,
        });
      }

      if (action === 'configure_flutterwave_gateway') {
        return configurePlatformFlutterwaveCredentials(tx, caller, {
          mode: input.mode === 'live' ? 'live' : 'test',
          publicKey: String(input.publicKey || ''),
          secretKey: input.secretKey ? String(input.secretKey) : undefined,
          encryptionKey: input.encryptionKey ? String(input.encryptionKey) : undefined,
          webhookSecret: input.webhookSecret ? String(input.webhookSecret) : undefined,
        });
      }

      if (action === 'validate_flutterwave_test_mode') {
        return validatePlatformFlutterwaveTestMode(tx, caller, {
          confirmTestModeValidated: input.confirmTestModeValidated === true,
          testReference: input.testReference ? String(input.testReference) : undefined,
        });
      }

      if (action === 'verify_flutterwave_readiness') {
        return verifyPlatformFlutterwaveReadiness(tx, caller);
      }

      if (action === 'activate_flutterwave_gateway') {
        return activatePlatformFlutterwaveGateway(tx, caller, {
          confirmActivation: input.confirmActivation === true,
          confirmationPhrase: input.confirmationPhrase ? String(input.confirmationPhrase) : undefined,
        });
      }

      if (action === 'deactivate_flutterwave_gateway') {
        return deactivatePlatformFlutterwaveGateway(
          tx,
          caller,
          input.reason ? String(input.reason) : undefined
        );
      }

      throw new AuthError('Unknown governance action', 400, 'INVALID_ACTION');
    },
    dbOverride
  );
}
