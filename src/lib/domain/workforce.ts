import { randomInt } from 'node:crypto';
import { getDb, newId, nowIso, withTenantTransaction, type DbClient } from '@/lib/db/client';
import {
  generateToken,
  hashPasswordAsync,
  hashToken,
  validateNewPasswordPolicy,
  verifyPasswordAsync,
} from '@/lib/auth/crypto';
import { checkEmailExistsRpc } from '@/lib/auth/pg-auth-rpc';
import {
  ALL_PERMISSIONS,
  isValidPermission,
  Permission,
  ROLE_DEFAULT_PERMISSIONS,
  StaffRole,
} from '@/lib/auth/permissions';
import {
  AuthError,
  AuthSession,
  buildSqlBranchFilter,
  resolveScopedBranchFilter,
  revokeAllSessionsForUser,
  TrustedEmployeeAuthority,
} from '@/lib/auth/session';
import { notifyCeoWorkforceEvent } from '@/lib/auth/employee-authority';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { getBrandContactConfig } from '@/lib/config/brand-contact';
import { sendTransactionalEmail } from '@/lib/email/mailer';
import { escapeHtml, renderBrandedPlatformEmail } from '@/lib/email/templates';
import { assertTransactionalQuota } from '@/lib/saas/subscriptions';
import { DomainError, safeJsonParse } from '@/lib/utils/format';

const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const OWNERSHIP_TRANSFER_MAX_FAILED_ATTEMPTS = 5;

let workforceTestObserver: {
  onInviteToken?: (event: { inviteId: string; email: string; rawToken: string; inviteUrl: string }) => void;
  onOwnershipTransferCode?: (event: { transferId: string; email: string; verificationCode: string }) => void;
} | null = null;

export function setWorkforceTestObserver(
  observer: {
    onInviteToken?: (event: { inviteId: string; email: string; rawToken: string; inviteUrl: string }) => void;
    onOwnershipTransferCode?: (event: { transferId: string; email: string; verificationCode: string }) => void;
  } | null
): void {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    workforceTestObserver = observer;
  }
}

export function isValidEmployeeEmail(email: string): boolean {
  const clean = email.trim().toLowerCase();
  return clean.length >= 5 && clean.length <= 254 && EMAIL_FORMAT_REGEX.test(clean);
}

/**
 * Queries immutable tenant audit logs inside an RLS-enforced tenant transaction
 * with optional search, action, entityType, actorUserId, branch, and date filters.
 */
export async function queryEnterpriseAuditLogs(
  session: AuthSession,
  params: {
    branchId?: string | null;
    action?: string | null;
    entityType?: string | null;
    entityId?: string | null;
    actorUserId?: string | null;
    search?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
    page?: number;
    limit?: number;
  }
) {
  const scope = await resolveScopedBranchFilter(
    session,
    params.branchId || null,
    'view enterprise audit logs',
    { allowCentralAccounting: true }
  );

  const page = Math.max(1, Number(params.page || 1));
  const limit = Math.min(100, Math.max(1, Number(params.limit || 40)));
  const offset = (page - 1) * limit;

  return withTenantTransaction(session.businessId!, async (tx) => {
    const clauses: string[] = ['a.business_id = ?'];
    const args: unknown[] = [session.businessId!];

    if (!scope.allBranches) {
      const fB = buildSqlBranchFilter('a.branch_id', scope);
      // Scope restricted managers strictly to their authorized branches
      if (fB.clause) {
        clauses.push(fB.clause.replace(/^\s*AND\s+/, ''));
        args.push(...fB.args);
      }
    }

    if (params.action?.trim()) {
      clauses.push('a.action = ?');
      args.push(params.action.trim());
    }
    if (params.entityType?.trim()) {
      clauses.push('a.entity_type = ?');
      args.push(params.entityType.trim());
    }
    if (params.entityId?.trim()) {
      clauses.push('a.entity_id = ?');
      args.push(params.entityId.trim());
    }
    if (params.actorUserId?.trim()) {
      clauses.push('a.actor_user_id = ?');
      args.push(params.actorUserId.trim());
    }
    if (params.dateFrom?.trim()) {
      clauses.push('a.created_at >= ?');
      args.push(params.dateFrom.trim());
    }
    if (params.dateTo?.trim()) {
      clauses.push('a.created_at <= ?');
      args.push(`${params.dateTo.trim()}T23:59:59`);
    }
    if (params.search?.trim()) {
      const pat = `%${params.search.trim().toLowerCase()}%`;
      clauses.push(
        '(LOWER(a.actor_name) LIKE ? OR LOWER(a.action) LIKE ? OR LOWER(a.entity_type) LIKE ? OR LOWER(a.entity_id) LIKE ? OR LOWER(COALESCE(a.new_value_json, \'\')) LIKE ?)'
      );
      args.push(pat, pat, pat, pat, pat);
    }

    const whereSql = clauses.join(' AND ');
    const countRow = (await tx
      .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs a WHERE ${whereSql}`)
      .get(...args)) as { cnt: number } | undefined;
    const total = Number(countRow?.cnt || 0);

    const rows = (await tx
      .prepare(
        `SELECT a.*, b.name AS branch_name
         FROM audit_logs a
         LEFT JOIN branches b ON b.id = a.branch_id
         WHERE ${whereSql}
         ORDER BY a.created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...args, limit, offset)) as Array<Record<string, unknown>>;

    return {
      logs: rows,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  });
}

/**
 * Issues a time-limited, single-use staff onboarding invitation, reserving transactional
 * quota at issuance and enforcing strict tenant/branch/role authority.
 */
export async function createEmployeeInvitation(params: {
  session: AuthSession;
  caller: TrustedEmployeeAuthority;
  email: string;
  fullName: string;
  phone?: string;
  role: StaffRole;
  branchId: string;
  departmentId: string | null;
  delegatedBranchIds: string[];
  permissions: Permission[];
  permissionOverrides?: { grants: Permission[]; revokes: Permission[] };
  originUrl?: string;
}) {
  const email = params.email.trim().toLowerCase();
  const fullName = params.fullName.trim();
  if (!fullName || !isValidEmployeeEmail(email)) {
    throw new DomainError('A valid full name and email address are required for invitations.', 400, 'INVALID_EMAIL');
  }

  const rawToken = generateToken(24);
  const tokenHash = hashToken(rawToken);
  const inviteId = newId('inv');
  const now = nowIso();
  const expiresAt = new Date(Date.now() + 72 * 3600 * 1000).toISOString();

  let businessName = 'HOSPITALITY OS';
  await withTenantTransaction(params.session.businessId!, async (tx) => {
    await assertTransactionalQuota(tx, params.session.businessId!, { checkStaffLimit: true });

    const existingUser = await checkEmailExistsRpc(tx, email);
    if (existingUser) {
      throw new DomainError(
        'An account with this email already exists. Every employee must have a unique individual login.',
        409,
        'DUPLICATE_EMAIL'
      );
    }

    const existingInvite = (await tx
      .prepare(
        `SELECT id FROM employee_invitations
         WHERE business_id = ? AND LOWER(email) = ? AND status = 'pending' LIMIT 1`
      )
      .get(params.session.businessId!, email)) as { id: string } | undefined;
    if (existingInvite) {
      throw new DomainError(
        'A pending invitation already exists for this email address. Revoke or wait for expiry before resending.',
        409,
        'DUPLICATE_INVITATION'
      );
    }

    const bizRow = (await tx
      .prepare(`SELECT name FROM businesses WHERE id = ? LIMIT 1`)
      .get(params.session.businessId!)) as { name?: string } | undefined;
    if (bizRow?.name) businessName = bizRow.name;

    await tx
      .prepare(
        `INSERT INTO employee_invitations
         (id, business_id, branch_id, department_id, delegated_branches_json, email, full_name, phone, role,
          permissions_json, permission_overrides_json, token_hash, status, invited_by_user_id, invited_by_name, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
      )
      .run(
        inviteId,
        params.session.businessId!,
        params.branchId,
        params.departmentId,
        JSON.stringify(params.delegatedBranchIds),
        email,
        fullName,
        String(params.phone || '').trim(),
        params.role,
        JSON.stringify(params.permissions),
        JSON.stringify(params.permissionOverrides || { grants: [], revokes: [] }),
        tokenHash,
        params.caller.userId,
        params.session.fullName,
        expiresAt,
        now
      );

    await recordAuditLog(tx, {
      businessId: params.session.businessId!,
      branchId: params.branchId,
      departmentId: params.departmentId,
      actorUserId: params.caller.userId,
      actorName: params.session.fullName,
      action: 'employee_invitation_sent',
      entityType: 'employee_invitation',
      entityId: inviteId,
      newValue: {
        email,
        fullName,
        role: params.role,
        branchId: params.branchId,
        departmentId: params.departmentId,
        delegatedBranchIds: params.delegatedBranchIds,
        permissionsGranted: params.permissions,
        recruitedByManager: !params.caller.isCeo,
        actorRole: params.caller.role,
        expiresAt,
      },
    });

    if (!params.caller.isCeo) {
      await notifyCeoWorkforceEvent(tx, {
        businessId: params.session.businessId!,
        title: 'Employee Invitation Sent by Manager',
        message: `${params.session.fullName} invited ${fullName} (${email}) as ${params.role}.`,
        linkUrl: '/ceo',
      });
    }
  });

  const baseUrl = params.originUrl || getBrandContactConfig().websiteUrl;
  const inviteUrl = `${baseUrl.replace(/\/$/, '')}/accept-invite?token=${encodeURIComponent(rawToken)}`;

  let emailDelivered = false;
  let deliveryState: 'accepted' | 'dev_console' | 'failed' = 'failed';
  try {
    const brand = getBrandContactConfig();
    const rendered = renderBrandedPlatformEmail({
      category: 'general',
      subject: `You are invited to join ${businessName} on HOSPITALITY OS`,
      heading: `Staff Workspace Invitation — ${businessName}`,
      bodyHtml: `<p>Hello ${escapeHtml(fullName)},</p><p>${escapeHtml(params.session.fullName)} has invited you to activate your individual <strong>${escapeHtml(params.role.replace(/_/g, ' '))}</strong> account at <strong>${escapeHtml(businessName)}</strong>.</p><p>Use the button below to set your password and sign in securely. This invitation expires in 72 hours.</p>`,
      ctaLabel: 'Accept Invitation & Set Password',
      ctaUrl: inviteUrl,
      tokens: { business_name: businessName, support_email: brand.supportEmail },
      footerText: `${brand.brandName} • https://hospitalityos.ng`,
      supportEmail: brand.supportEmail,
    });
    const sendRes = await sendTransactionalEmail({
      to: email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      auditContext: {
        businessId: params.session.businessId!,
        category: 'general',
        recipientName: fullName,
        actorName: params.session.fullName,
      },
    });
    emailDelivered = sendRes.delivered;
    deliveryState = sendRes.deliveryState;
  } catch {
    // Email delivery telemetry failure must not invalidate committed invitation record
  }

  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    workforceTestObserver?.onInviteToken?.({ inviteId, email, rawToken, inviteUrl });
  }

  return { id: inviteId, email, fullName, role: params.role, expiresAt, emailDelivered, deliveryState };
}

/**
 * Rotates an active pending invitation token cleanly and re-delivers the activation link
 * strictly to the invitee's registered email address without exposing the token in HTTP responses.
 */
export async function resendEmployeeInvitation(params: {
  session: AuthSession & { businessId: string };
  caller: TrustedEmployeeAuthority;
  invitationId: string;
  originUrl?: string;
  checkBranchAccess: (branchId: string) => void;
}) {
  const rawToken = generateToken(24);
  const tokenHash = hashToken(rawToken);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + 72 * 3600 * 1000).toISOString();

  let targetEmail = '';
  let targetName = '';
  let role = '';
  let businessName = 'HOSPITALITY OS';

  await withTenantTransaction(params.session.businessId, async (tx) => {
    await assertTransactionalQuota(tx, params.session.businessId, { checkStaffLimit: true });

    const inv = (await tx
      .prepare(
        `SELECT id, branch_id, email, full_name, role, status
         FROM employee_invitations
         WHERE id = ? AND business_id = ?
         LIMIT 1${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`
      )
      .get(params.invitationId, params.session.businessId)) as
      | { id: string; branch_id: string; email: string; full_name: string; role: string; status: string }
      | undefined;

    if (!inv) {
      throw new AuthError('Invitation not found', 404, 'INVITE_NOT_FOUND');
    }
    params.checkBranchAccess(String(inv.branch_id));
    if (inv.status !== 'pending') {
      throw new AuthError(`Cannot resend an invitation that is ${inv.status}.`, 409, 'INVITE_INACTIVE');
    }

    const bizRow = (await tx
      .prepare(`SELECT name FROM businesses WHERE id = ? LIMIT 1`)
      .get(params.session.businessId)) as { name?: string } | undefined;
    if (bizRow?.name) businessName = bizRow.name;

    targetEmail = String(inv.email).trim().toLowerCase();
    targetName = String(inv.full_name);
    role = String(inv.role);

    await tx
      .prepare(`UPDATE employee_invitations SET token_hash = ?, expires_at = ? WHERE id = ? AND business_id = ?`)
      .run(tokenHash, expiresAt, inv.id, params.session.businessId);

    await recordAuditLog(tx, {
      businessId: params.session.businessId,
      branchId: String(inv.branch_id),
      actorUserId: params.caller.userId,
      actorName: params.session.fullName,
      action: 'employee_invitation_resent',
      entityType: 'employee_invitation',
      entityId: inv.id,
      newValue: { email: targetEmail, expiresAt },
    });
  });

  const baseUrl = params.originUrl || getBrandContactConfig().websiteUrl;
  const inviteUrl = `${baseUrl.replace(/\/$/, '')}/accept-invite?token=${encodeURIComponent(rawToken)}`;
  let emailDelivered = false;
  let deliveryState: 'accepted' | 'dev_console' | 'failed' = 'failed';
  try {
    const brand = getBrandContactConfig();
    const rendered = renderBrandedPlatformEmail({
      category: 'general',
      subject: `Reminder: Your invitation to join ${businessName} on HOSPITALITY OS`,
      heading: `Staff Workspace Invitation — ${businessName}`,
      bodyHtml: `<p>Hello ${escapeHtml(targetName)},</p><p>${escapeHtml(params.session.fullName)} sent a fresh link to activate your individual <strong>${escapeHtml(role.replace(/_/g, ' '))}</strong> account at <strong>${escapeHtml(businessName)}</strong>.</p><p>Use the button below to set your password and sign in securely. This updated link expires in 72 hours.</p>`,
      ctaLabel: 'Accept Invitation & Set Password',
      ctaUrl: inviteUrl,
      tokens: { business_name: businessName, support_email: brand.supportEmail },
      footerText: `${brand.brandName} • https://hospitalityos.ng`,
      supportEmail: brand.supportEmail,
    });
    const sendRes = await sendTransactionalEmail({
      to: targetEmail,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      auditContext: {
        businessId: params.session.businessId,
        category: 'general',
        recipientName: targetName,
        actorName: params.session.fullName,
      },
    });
    emailDelivered = sendRes.delivered;
    deliveryState = sendRes.deliveryState;
  } catch {
    // Non-blocking telemetry failure
  }

  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    workforceTestObserver?.onInviteToken?.({
      inviteId: params.invitationId,
      email: targetEmail,
      rawToken,
      inviteUrl,
    });
  }

  return { id: params.invitationId, email: targetEmail, expiresAt, emailDelivered, deliveryState };
}

/**
 * Validates and accepts a staff invitation atomically inside a tenant transaction,
 * re-checking subscription seat quota at acceptance time.
 */
export async function lookupEmployeeInvitationByTokenHash(
  db: DbClient,
  tokenHash: string
): Promise<
  | {
      id: string;
      business_id: string;
      email: string;
      full_name: string;
      role: string;
      status: string;
      expires_at: string;
      business_name: string;
      branch_name: string;
      department_name: string | null;
    }
  | undefined
> {
  if (db.dialect === 'postgres') {
    const fnCheck = (await db
      .prepare(`SELECT to_regprocedure('public.lookup_employee_invitation_by_token_hash(text)') IS NOT NULL AS has_fn`)
      .get()) as { has_fn?: boolean } | undefined;
    if (fnCheck?.has_fn) {
      return (await db
        .prepare(`SELECT * FROM public.lookup_employee_invitation_by_token_hash(?)`)
        .get(tokenHash)) as
        | {
            id: string;
            business_id: string;
            email: string;
            full_name: string;
            role: string;
            status: string;
            expires_at: string;
            business_name: string;
            branch_name: string;
            department_name: string | null;
          }
        | undefined;
    }
  }

  return (await db
    .prepare(
      `SELECT i.id, i.business_id, i.email, i.full_name, i.role, i.status, i.expires_at,
              b.name AS business_name, br.name AS branch_name, d.name AS department_name
       FROM employee_invitations i
       JOIN businesses b ON b.id = i.business_id
       JOIN branches br ON br.id = i.branch_id
       LEFT JOIN departments d ON d.id = i.department_id
       WHERE i.token_hash = ? LIMIT 1`
    )
    .get(tokenHash)) as
    | {
        id: string;
        business_id: string;
        email: string;
        full_name: string;
        role: string;
        status: string;
        expires_at: string;
        business_name: string;
        branch_name: string;
        department_name: string | null;
      }
    | undefined;
}

export async function acceptEmployeeInvitation(params: {
  rawToken: string;
  password: string;
  fullName?: string;
  phone?: string;
}) {
  const cleanToken = params.rawToken.trim();
  if (!cleanToken) {
    throw new DomainError('Invitation token is required.', 400, 'INVALID_INVITE_TOKEN');
  }
  const pwCheck = validateNewPasswordPolicy(params.password);
  if (!pwCheck.valid) {
    throw new DomainError(pwCheck.error || 'Password policy failed.', 400, 'INVALID_PASSWORD');
  }

  const tokenHash = hashToken(cleanToken);
  const db = await getDb();
  const lookup = await lookupEmployeeInvitationByTokenHash(db, tokenHash);

  if (!lookup) {
    throw new DomainError('Invitation not found or has already been used.', 404, 'INVITE_NOT_FOUND');
  }
  if (lookup.status !== 'pending') {
    throw new DomainError(`Invitation is no longer active (${lookup.status}).`, 409, 'INVITE_INACTIVE');
  }
  if (new Date(lookup.expires_at).getTime() <= Date.now()) {
    throw new DomainError('Invitation has expired. Request a new invitation from management.', 410, 'INVITE_EXPIRED');
  }

  const passwordHash = await hashPasswordAsync(pwCheck.password);
  const userId = newId('usr');
  const employeeId = newId('emp');
  const now = nowIso();

  let createdMeta: {
    userId: string;
    employeeId: string;
    businessId: string;
    branchId: string;
    role: string;
    email: string;
  } | null = null;

  await withTenantTransaction(lookup.business_id, async (tx) => {
    const inv = (await tx
      .prepare(
        `SELECT * FROM employee_invitations WHERE id = ? AND business_id = ? LIMIT 1${
          tx.dialect === 'postgres' ? ' FOR UPDATE' : ''
        }`
      )
      .get(lookup.id, lookup.business_id)) as Record<string, unknown> | undefined;

    if (!inv || inv.status !== 'pending') {
      throw new DomainError('Invitation is no longer pending.', 409, 'INVITE_INACTIVE');
    }
    if (new Date(String(inv.expires_at)).getTime() <= Date.now()) {
      await tx
        .prepare(`UPDATE employee_invitations SET status = 'expired' WHERE id = ? AND business_id = ?`)
        .run(lookup.id, lookup.business_id);
      throw new DomainError('Invitation has expired.', 410, 'INVITE_EXPIRED');
    }

    await assertTransactionalQuota(tx, lookup.business_id, { checkStaffLimit: true });

    const email = String(inv.email).trim().toLowerCase();
    const dupUser = await checkEmailExistsRpc(tx, email);
    if (dupUser) {
      throw new DomainError('An account with this email already exists.', 409, 'DUPLICATE_EMAIL');
    }

    const branchId = String(inv.branch_id);
    await assertBranchOperational(tx, lookup.business_id, branchId, 'accept employee invitation', {
      allowTemporarilyClosed: true,
    });

    const fullName = params.fullName?.trim() || String(inv.full_name);
    const phone = params.phone?.trim() || String(inv.phone || '');
    const employeeCode = `EMP-${Math.floor(1000 + Math.random() * 9000)}`;
    const role = String(inv.role);

    await tx
      .prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, email_verified_at, is_active)
         VALUES (?, ?, ?, ?, ?, 'staff', 1, ?, 1)`
      )
      .run(userId, email, phone, passwordHash, fullName, now);

    await tx
      .prepare(
        `INSERT INTO employees
         (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json, permission_overrides_json, delegated_branches_json, created_by_user_id, activated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        employeeId,
        userId,
        lookup.business_id,
        branchId,
        inv.department_id ? String(inv.department_id) : null,
        role,
        employeeCode,
        String(inv.permissions_json || '[]'),
        String(inv.permission_overrides_json || '{"grants":[],"revokes":[]}'),
        String(inv.delegated_branches_json || '[]'),
        inv.invited_by_user_id ? String(inv.invited_by_user_id) : null,
        now
      );

    await tx
      .prepare(
        `UPDATE employee_invitations
         SET status = 'accepted', accepted_at = ?, accepted_user_id = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(now, userId, lookup.id, lookup.business_id);

    await recordAuditLog(tx, {
      businessId: lookup.business_id,
      branchId,
      departmentId: inv.department_id ? String(inv.department_id) : null,
      actorUserId: userId,
      actorName: fullName,
      action: 'employee_invitation_accepted',
      entityType: 'employee',
      entityId: employeeId,
      newValue: {
        invitationId: lookup.id,
        email,
        role,
        branchId,
        invitedByUserId: inv.invited_by_user_id || null,
        invitedByName: inv.invited_by_name || null,
        activatedAt: now,
      },
    });

    await notifyCeoWorkforceEvent(tx, {
      businessId: lookup.business_id,
      title: 'Invited Employee Account Activated',
      message: `${fullName} (${role}) accepted their invitation${inv.invited_by_name ? ` from ${String(inv.invited_by_name)}` : ''} and activated their account.`,
      linkUrl: '/ceo',
    });

    createdMeta = { userId, employeeId, businessId: lookup.business_id, branchId, role, email };
  });

  return createdMeta!;
}

/**
 * Step 1 of auditable Business Ownership Transfer:
 * Verifies the current owner's password, validates target active employee eligibility,
 * issues a single-use verification token/OTP, and writes an immutable audit log.
 */
export async function initiateOwnershipTransfer(params: {
  session: AuthSession & { businessId: string; employeeId: string };
  currentPassword: string;
  targetEmployeeId: string;
  reason: string;
}) {
  const cleanReason = params.reason.trim();
  if (cleanReason.length < 5) {
    throw new DomainError('Please state a clear reason for ownership transfer (at least 5 characters).', 400);
  }

  const rawCode = String(randomInt(100000, 1000000));
  const tokenHash = hashToken(rawCode);
  const transferId = newId('owt');
  const now = nowIso();
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

  let targetEmail = '';
  let targetName = '';
  let ownerEmail = '';
  let businessName = 'HOSPITALITY OS';

  await withTenantTransaction(params.session.businessId, async (tx) => {
    const biz = (await tx
      .prepare(
        `SELECT id, name, owner_user_id FROM businesses WHERE id = ? LIMIT 1${
          tx.dialect === 'postgres' ? ' FOR UPDATE' : ''
        }`
      )
      .get(params.session.businessId)) as { id: string; name: string; owner_user_id: string | null } | undefined;
    if (!biz) throw new DomainError('Business not found', 404);
    businessName = biz.name;

    if (!biz.owner_user_id || String(biz.owner_user_id) !== String(params.session.userId)) {
      throw new AuthError('Only the verified business owner may initiate an ownership transfer.', 403, 'FORBIDDEN_CEO_ONLY');
    }

    const ownerUser = (await tx
      .prepare(`SELECT id, email, email_verified, password_hash FROM users WHERE id = ? LIMIT 1`)
      .get(params.session.userId)) as
      | { id: string; email: string; email_verified: number; password_hash: string }
      | undefined;
    if (!ownerUser || !(await verifyPasswordAsync(params.currentPassword, ownerUser.password_hash))) {
      throw new AuthError('Current owner password verification failed.', 403, 'INVALID_CREDENTIALS');
    }
    if (Number(ownerUser.email_verified ?? 0) === 0 || !ownerUser.email) {
      throw new AuthError(
        'Your business owner email address must be verified before initiating an ownership transfer.',
        403,
        'EMAIL_NOT_VERIFIED'
      );
    }
    ownerEmail = String(ownerUser.email).trim().toLowerCase();

    const existingPending = await tx
      .prepare(
        `SELECT id FROM ownership_transfers WHERE business_id = ? AND status = 'pending_acceptance' LIMIT 1`
      )
      .get(params.session.businessId);
    if (existingPending) {
      throw new DomainError('An ownership transfer is already pending completion or cancellation.', 409);
    }

    const target = (await tx
      .prepare(
        `SELECT e.id, e.user_id, e.role, e.status, u.email, u.full_name, u.portal_type, u.is_active
         FROM employees e
         JOIN users u ON u.id = e.user_id
         WHERE e.id = ? AND e.business_id = ?
         LIMIT 1`
      )
      .get(params.targetEmployeeId, params.session.businessId)) as
      | {
          id: string;
          user_id: string;
          role: string;
          status: string;
          email: string;
          full_name: string;
          portal_type: string;
          is_active: number;
        }
      | undefined;

    if (!target || target.status !== 'active' || !target.is_active) {
      throw new DomainError('Target successor must be an active employee of this business.', 400);
    }
    if (target.user_id === params.session.userId) {
      throw new DomainError('Cannot transfer business ownership to yourself.', 400);
    }
    if (target.portal_type !== 'staff' || target.role === 'rider') {
      throw new DomainError('Ownership can only be transferred to an active management or staff employee account.', 400);
    }

    targetEmail = target.email;
    targetName = target.full_name;

    await tx
      .prepare(
        `INSERT INTO ownership_transfers
         (id, business_id, from_user_id, to_user_id, to_employee_id, status, reason, verification_method,
          initiated_by_user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending_acceptance', ?, 'password_and_otp', ?, ?, ?, ?)`
      )
      .run(
        transferId,
        params.session.businessId,
        params.session.userId,
        target.user_id,
        target.id,
        cleanReason,
        params.session.userId,
        tokenHash,
        expiresAt,
        now
      );

    await recordAuditLog(tx, {
      businessId: params.session.businessId,
      actorUserId: params.session.userId,
      actorName: params.session.fullName,
      action: 'ownership_transfer_initiated',
      entityType: 'ownership_transfer',
      entityId: transferId,
      previousValue: { ownerUserId: params.session.userId },
      newValue: { targetUserId: target.user_id, targetEmployeeId: target.id, targetEmail, reason: cleanReason, expiresAt },
    });
  });

  let emailDelivered = false;
  let deliveryState: 'accepted' | 'dev_console' | 'failed' = 'failed';
  try {
    const brand = getBrandContactConfig();
    const rendered = renderBrandedPlatformEmail({
      category: 'announcements',
      subject: `Ownership Transfer Confirmation Code — ${businessName}`,
      heading: `Business Ownership Transfer Initiated`,
      bodyHtml: `<p>Hello ${escapeHtml(params.session.fullName)},</p><p>An ownership transfer to <strong>${escapeHtml(targetName)} (${escapeHtml(targetEmail)})</strong> has been initiated.</p><p><strong>Verification Code:</strong> ${escapeHtml(rawCode)} (expires in 30 minutes).</p><p>If you did not initiate this request, cancel it immediately and rotate your password.</p>`,
      tokens: { business_name: businessName, support_email: brand.supportEmail },
      footerText: `${brand.brandName} • https://hospitalityos.ng`,
      supportEmail: brand.supportEmail,
    });
    const sendRes = await sendTransactionalEmail({
      to: ownerEmail,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      auditContext: {
        businessId: params.session.businessId,
        category: 'announcements',
        recipientName: params.session.fullName,
        actorName: params.session.fullName,
      },
    });
    emailDelivered = sendRes.delivered;
    deliveryState = sendRes.deliveryState;
  } catch {
    // Non-blocking notification failure
  }

  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    workforceTestObserver?.onOwnershipTransferCode?.({
      transferId,
      email: ownerEmail,
      verificationCode: rawCode,
    });
  }

  const maskedOwnerEmail = ownerEmail.replace(/^([^@]{1,2})[^@]*(@.*)$/, '$1***$2');
  return {
    transferId,
    targetName,
    targetEmail,
    expiresAt,
    deliveredTo: maskedOwnerEmail,
    emailDelivered,
    deliveryState,
  };
}

/**
 * Step 2 of auditable Business Ownership Transfer:
 * Atomically swaps verified owner identity (`businesses.owner_user_id`, `portal_type`,
 * `employees.role`) after validating the cryptographic OTP, enforcing a strict 5-attempt
 * lockout cap that commits failed attempt counters atomically, and revoking all sessions
 * for both outgoing and incoming owners.
 */
export async function completeOwnershipTransfer(params: {
  session: AuthSession & { businessId: string; employeeId: string };
  transferId: string;
  verificationCode: string;
}) {
  const cleanCode = params.verificationCode.trim();
  if (!cleanCode) {
    throw new DomainError('Verification code is required to complete ownership transfer.', 400);
  }
  const codeHash = hashToken(cleanCode);
  const now = nowIso();

  type TransferStepOutcome =
    | { ok: true; newOwnerUserId: string; previousOwnerUserId: string }
    | { ok: false; kind: 'not_found' | 'expired' | 'locked' | 'invalid_code' | 'forbidden_actor' | 'target_inactive'; attemptsRemaining?: number };

  const outcome = await withTenantTransaction<TransferStepOutcome>(params.session.businessId, async (tx) => {
    const biz = (await tx
      .prepare(
        `SELECT id, owner_user_id FROM businesses WHERE id = ? LIMIT 1${
          tx.dialect === 'postgres' ? ' FOR UPDATE' : ''
        }`
      )
      .get(params.session.businessId)) as { id: string; owner_user_id: string | null } | undefined;
    if (!biz) throw new DomainError('Business not found', 404);

    const tr = (await tx
      .prepare(
        `SELECT * FROM ownership_transfers WHERE id = ? AND business_id = ? LIMIT 1${
          tx.dialect === 'postgres' ? ' FOR UPDATE' : ''
        }`
      )
      .get(params.transferId, params.session.businessId)) as Record<string, unknown> | undefined;

    if (!tr) {
      return { ok: false, kind: 'not_found' };
    }
    if (tr.status === 'locked') {
      return { ok: false, kind: 'locked' };
    }
    if (tr.status !== 'pending_acceptance') {
      return { ok: false, kind: 'not_found' };
    }
    if (new Date(String(tr.expires_at)).getTime() <= Date.now()) {
      await tx
        .prepare(`UPDATE ownership_transfers SET status = 'expired' WHERE id = ? AND business_id = ?`)
        .run(params.transferId, params.session.businessId);
      return { ok: false, kind: 'expired' };
    }

    const fromUserId = String(tr.from_user_id);
    const toUserId = String(tr.to_user_id);
    if (String(params.session.userId) !== fromUserId || !biz.owner_user_id || String(biz.owner_user_id) !== fromUserId) {
      return { ok: false, kind: 'forbidden_actor' };
    }

    const priorFailures = Number(tr.failed_attempts || 0);
    if (priorFailures >= OWNERSHIP_TRANSFER_MAX_FAILED_ATTEMPTS) {
      await tx
        .prepare(`UPDATE ownership_transfers SET status = 'locked', cancelled_at = ? WHERE id = ? AND business_id = ?`)
        .run(now, params.transferId, params.session.businessId);
      return { ok: false, kind: 'locked' };
    }

    if (String(tr.token_hash) !== codeHash) {
      const nextAttempts = priorFailures + 1;
      const shouldLock = nextAttempts >= OWNERSHIP_TRANSFER_MAX_FAILED_ATTEMPTS;
      await tx
        .prepare(
          `UPDATE ownership_transfers
           SET failed_attempts = ?,
               status = ?,
               cancelled_at = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(
          nextAttempts,
          shouldLock ? 'locked' : 'pending_acceptance',
          shouldLock ? now : tr.cancelled_at ?? null,
          params.transferId,
          params.session.businessId
        );

      await recordAuditLog(tx, {
        businessId: params.session.businessId,
        actorUserId: params.session.userId,
        actorName: params.session.fullName,
        action: shouldLock ? 'ownership_transfer_locked' : 'ownership_transfer_code_failed',
        entityType: 'ownership_transfer',
        entityId: params.transferId,
        newValue: { failedAttempts: nextAttempts, locked: shouldLock },
      });

      if (shouldLock) {
        await tx
          .prepare(
            `INSERT INTO loss_prevention_alerts
             (id, business_id, employee_user_id, alert_type, risk_level, explanation)
             VALUES (?, ?, ?, 'ownership_transfer_locked', 'critical', ?)`
          )
          .run(
            newId('lpa'),
            params.session.businessId,
            params.session.userId,
            `Ownership transfer ${params.transferId} was locked after ${nextAttempts} invalid verification code attempts.`
          );
      }

      return {
        ok: false,
        kind: shouldLock ? 'locked' : 'invalid_code',
        attemptsRemaining: Math.max(0, OWNERSHIP_TRANSFER_MAX_FAILED_ATTEMPTS - nextAttempts),
      };
    }

    const targetEmp = (await tx
      .prepare(`SELECT id, status FROM employees WHERE id = ? AND user_id = ? AND business_id = ? LIMIT 1`)
      .get(String(tr.to_employee_id), toUserId, params.session.businessId)) as
      | { id: string; status: string }
      | undefined;
    if (!targetEmp || targetEmp.status !== 'active') {
      return { ok: false, kind: 'target_inactive' };
    }

    // Demote outgoing owner first so single-CEO partial unique index remains satisfied at all times.
    await tx
      .prepare(
        `UPDATE employees
         SET role = 'manager', permissions_json = ?, updated_at = ?
         WHERE user_id = ? AND business_id = ?`
      )
      .run(JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager), now, fromUserId, params.session.businessId);
    await tx
      .prepare(`UPDATE users SET portal_type = 'staff', updated_at = ? WHERE id = ?`)
      .run(now, fromUserId);

    // Promote incoming verified owner.
    await tx
      .prepare(
        `UPDATE employees
         SET role = 'ceo', permissions_json = ?, delegated_branches_json = '[]', updated_at = ?
         WHERE id = ? AND user_id = ? AND business_id = ?`
      )
      .run(JSON.stringify(ALL_PERMISSIONS), now, targetEmp.id, toUserId, params.session.businessId);
    await tx
      .prepare(`UPDATE users SET portal_type = 'ceo', updated_at = ? WHERE id = ?`)
      .run(now, toUserId);
    await tx
      .prepare(`UPDATE businesses SET owner_user_id = ?, updated_at = ? WHERE id = ?`)
      .run(toUserId, now, params.session.businessId);

    await tx
      .prepare(
        `UPDATE ownership_transfers
         SET status = 'completed', accepted_by_user_id = ?, completed_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(params.session.userId, now, params.transferId, params.session.businessId);

    await revokeAllSessionsForUser(tx, fromUserId);
    await revokeAllSessionsForUser(tx, toUserId);

    await recordAuditLog(tx, {
      businessId: params.session.businessId,
      actorUserId: params.session.userId,
      actorName: params.session.fullName,
      action: 'ownership_transferred',
      entityType: 'ownership_transfer',
      entityId: params.transferId,
      previousValue: { ownerUserId: fromUserId },
      newValue: { ownerUserId: toUserId, reason: tr.reason, sessionsRevokedForBoth: true },
    });

    return { ok: true, newOwnerUserId: toUserId, previousOwnerUserId: fromUserId };
  });

  if (!outcome.ok) {
    if (outcome.kind === 'locked') {
      throw new AuthError(
        'Ownership transfer has been locked after too many invalid verification attempts. Initiate a new transfer to proceed.',
        423,
        'TRANSFER_LOCKED'
      );
    }
    if (outcome.kind === 'expired') {
      throw new DomainError('Ownership transfer verification code has expired.', 410, 'TRANSFER_EXPIRED');
    }
    if (outcome.kind === 'invalid_code') {
      throw new AuthError(
        `Invalid ownership transfer verification code. ${outcome.attemptsRemaining ?? 0} attempt(s) remaining before lock.`,
        403,
        'INVALID_TRANSFER_CODE'
      );
    }
    if (outcome.kind === 'forbidden_actor') {
      throw new AuthError('Only the verified current owner can complete this ownership transfer.', 403, 'FORBIDDEN_CEO_ONLY');
    }
    if (outcome.kind === 'target_inactive') {
      throw new DomainError('Target successor account is no longer active.', 409, 'TARGET_INACTIVE');
    }
    throw new DomainError('Pending ownership transfer not found.', 404, 'TRANSFER_NOT_FOUND');
  }

  return { ok: true, newOwnerUserId: outcome.newOwnerUserId, previousOwnerUserId: outcome.previousOwnerUserId };
}

/**
 * Cancels a pending ownership transfer and logs an immutable cancellation audit entry.
 */
export async function cancelOwnershipTransfer(params: {
  session: AuthSession & { businessId: string; employeeId: string };
  transferId: string;
}) {
  const now = nowIso();
  return withTenantTransaction(params.session.businessId, async (tx) => {
    const upd = await tx
      .prepare(
        `UPDATE ownership_transfers
         SET status = 'cancelled', cancelled_at = ?
         WHERE id = ? AND business_id = ? AND status = 'pending_acceptance'`
      )
      .run(now, params.transferId, params.session.businessId);
    if (Number(upd.changes || 0) === 0) {
      throw new DomainError('No pending ownership transfer found to cancel.', 404);
    }
    await recordAuditLog(tx, {
      businessId: params.session.businessId,
      actorUserId: params.session.userId,
      actorName: params.session.fullName,
      action: 'ownership_transfer_cancelled',
      entityType: 'ownership_transfer',
      entityId: params.transferId,
    });
    return { ok: true };
  });
}

export function normalizePermissionsJson(raw: unknown): Permission[] {
  return safeJsonParse<string[]>(raw, []).filter((p): p is Permission => isValidPermission(p));
}
