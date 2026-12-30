import { cookies } from 'next/headers';
import { NextRequest } from 'next/server';
import {
  deferSqlitePostRollbackTask,
  getDb,
  newId,
  withPlatformAdminTransaction,
  withTenantTransaction,
  type DbClient,
} from '@/lib/db/client';
import { generateToken, hashToken, signSessionCookie, verifySessionCookie } from './crypto';
import { AuthError } from './errors';
import {
  getSessionInactivityTimeoutMs,
  isBusinessInactivityManagedPortal,
  PLATFORM_SESSION_ABSOLUTE_TTL_MS,
  PLATFORM_SESSION_IDLE_TIMEOUT_MS,
  SESSION_COOKIE_MAX_AGE_SECONDS,
} from './session-config';
import {
  ALL_PERMISSIONS,
  applyPermissionOverrides,
  isCeoAuthority,
  isCentralAccountingAuthority,
  isCompanyWideManagementRole,
  isManagementRole,
  isValidStaffRole,
  parsePermissionOverrides,
  Permission,
  PERMISSIONS,
  StaffRole,
} from './permissions';

export { AuthError };
export const SESSION_COOKIE_NAME = 'hos_session';

export function sessionCookieOptions(
  req: NextRequest,
  maxAge = SESSION_COOKIE_MAX_AGE_SECONDS,
  options?: { omitDomain?: boolean }
) {
  const hostname = req.nextUrl.hostname.toLowerCase();
  const sharedDomain =
    !options?.omitDomain &&
    process.env.NODE_ENV === 'production' &&
    (hostname === 'hospitalityos.ng' || hostname.endsWith('.hospitalityos.ng'))
      ? '.hospitalityos.ng'
      : undefined;

  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    maxAge,
    ...(sharedDomain ? { domain: sharedDomain } : {}),
  };
}

export interface AuthSession {
  sessionId: string;
  userId: string;
  email: string;
  fullName: string;
  portalType: 'customer' | 'staff' | 'ceo' | 'platform_admin';
  platformRole: string | null;
  businessId: string | null;
  branchId: string | null;
  delegatedBranchIds?: string[];
  departmentId: string | null;
  departmentType: string | null;
  departmentName: string | null;
  employeeId: string | null;
  role: string | null;
  permissions: string[];
  mustChangePassword?: boolean;
  mfaVerifiedAt?: string | null;
  portalScope?: string;
  customerId: string | null;
  riderId: string | null;
  riderType: 'business_owned' | 'external_pool' | null;
  expiresAt?: string;
  absoluteExpiresAt?: string | null;
}

async function resolveSessionTtlMs(
  db: DbClient,
  params: { userId: string; ttlHours?: number; ttlMs?: number; portalType?: string }
): Promise<{ ttlMs: number; portalType: string | undefined; absoluteExpiresAt: string | null }> {
  let portalType = params.portalType;
  if (!portalType) {
    const u = (db.dialect === 'postgres' && !db.rlsContext
      ? await db
          .prepare(`SELECT portal_type FROM public.auth_get_user_session_ttl_meta(?)`)
          .get(params.userId)
      : await db
          .prepare(`SELECT portal_type FROM users WHERE id = ?`)
          .get(params.userId)) as { portal_type?: string } | undefined;
    portalType = u?.portal_type;
  }

  const absoluteExpiresAt =
    portalType === 'platform_admin'
      ? new Date(Date.now() + PLATFORM_SESSION_ABSOLUTE_TTL_MS).toISOString()
      : null;

  if (typeof params.ttlMs === 'number' && Number.isFinite(params.ttlMs) && params.ttlMs > 0) {
    return { ttlMs: params.ttlMs, portalType, absoluteExpiresAt };
  }
  if (typeof params.ttlHours === 'number' && Number.isFinite(params.ttlHours) && params.ttlHours > 0) {
    return { ttlMs: params.ttlHours * 3600 * 1000, portalType, absoluteExpiresAt };
  }
  if (isBusinessInactivityManagedPortal(portalType)) {
    return { ttlMs: getSessionInactivityTimeoutMs(), portalType, absoluteExpiresAt };
  }
  if (portalType === 'platform_admin') {
    return { ttlMs: PLATFORM_SESSION_IDLE_TIMEOUT_MS, portalType, absoluteExpiresAt };
  }
  return { ttlMs: SESSION_COOKIE_MAX_AGE_SECONDS * 1000, portalType, absoluteExpiresAt };
}

export async function createUserSession(params: {
  userId: string;
  businessId?: string | null;
  branchId?: string | null;
  deviceInfo?: string;
  ipAddress?: string;
  ttlHours?: number;
  ttlMs?: number;
  portalType?: 'customer' | 'staff' | 'ceo' | 'platform_admin';
  mfaVerifiedAt?: string | null;
  portalScope?: string;
  tx?: DbClient;
}): Promise<{ rawToken: string; signedCookie: string; expiresAt: string; sessionId: string }> {
  const db = params.tx ?? (await getDb());
  const { ttlMs, portalType, absoluteExpiresAt } = await resolveSessionTtlMs(db, params);
  if (portalType === 'platform_admin' && !params.mfaVerifiedAt) {
    throw new AuthError(
      'Platform administrator sessions require verified TOTP MFA.',
      403,
      'MFA_VERIFICATION_REQUIRED'
    );
  }
  const rawToken = generateToken(32);
  const tokenHash = hashToken(rawToken);
  const sessionId = newId('sess');
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();

  const insertSession = async (exec: DbClient) => {
    await exec
      .prepare(
        `INSERT INTO sessions (id, token_hash, user_id, business_id, branch_id, device_info, ip_address, expires_at, last_active_at, absolute_expires_at, mfa_verified_at, portal_scope)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sessionId,
        tokenHash,
        params.userId,
        params.businessId ?? null,
        params.branchId ?? null,
        params.deviceInfo ?? '',
        params.ipAddress ?? '',
        expiresAt,
        now,
        absoluteExpiresAt,
        params.mfaVerifiedAt ?? null,
        params.portalScope ?? 'standard'
      );
  };

  if (portalType === 'platform_admin' && db.dialect === 'postgres' && !params.tx && !db.rlsContext) {
    await withPlatformAdminTransaction(params.userId, insertSession);
  } else if (db.dialect === 'postgres' && !params.tx && !db.rlsContext) {
    await db
      .prepare(
        `SELECT public.auth_create_user_session(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .get(
        sessionId,
        tokenHash,
        params.userId,
        params.businessId ?? null,
        params.branchId ?? null,
        params.deviceInfo ?? '',
        params.ipAddress ?? '',
        expiresAt,
        now,
        absoluteExpiresAt,
        params.mfaVerifiedAt ?? null,
        params.portalScope ?? 'standard'
      );
  } else {
    await insertSession(db);
  }

  return {
    rawToken,
    signedCookie: signSessionCookie(rawToken),
    expiresAt,
    sessionId,
  };
}

export async function resolveSessionFromRawToken(rawToken: string): Promise<AuthSession | null> {
  const db = await getDb();
  const tokenHash = hashToken(rawToken);
  const row = (db.dialect === 'postgres'
    ? await db
        .prepare(`SELECT * FROM public.auth_resolve_session_by_token_hash(?)`)
        .get(tokenHash)
    : await db
        .prepare(
          `SELECT s.id AS session_id, s.user_id, s.business_id AS session_business_id, s.branch_id AS session_branch_id,
                  s.expires_at, s.absolute_expires_at, s.mfa_verified_at, s.portal_scope, s.revoked_at,
                  u.email, u.full_name, u.portal_type, u.platform_role, u.email_verified, u.is_active AS user_active, u.must_change_password,
                  e.id AS employee_id, e.business_id AS emp_business_id, e.branch_id AS emp_branch_id,
                  e.delegated_branches_json, e.department_id, e.role, e.permissions_json, e.permission_overrides_json, e.status AS emp_status,
                  d.type AS department_type, d.name AS department_name,
                  c.id AS customer_id,
                  rd.id AS rider_id, rd.rider_type, rd.business_id AS rider_business_id, rd.branch_id AS rider_branch_id, rd.account_status AS rider_status,
                  b.status AS business_status, COALESCE(br.disable_staff_login, 0) AS disable_staff_login, COALESCE(br.full_lockdown, 0) AS full_lockdown
           FROM sessions s
           JOIN users u ON u.id = s.user_id
           LEFT JOIN employees e ON e.user_id = u.id
           LEFT JOIN departments d ON d.id = e.department_id
           LEFT JOIN customers c ON c.user_id = u.id
           LEFT JOIN riders rd ON rd.user_id = u.id
           LEFT JOIN businesses b ON b.id = COALESCE(e.business_id, rd.business_id, s.business_id)
           LEFT JOIN business_restrictions br ON br.business_id = b.id
           WHERE s.token_hash = ?`
        )
        .get(tokenHash)) as Record<string, unknown> | undefined;

  if (!row) return null;
  if (row.revoked_at) return null;
  if (!row.user_active) return null;
  if (Number(row.email_verified ?? 1) === 0) return null;
  if (new Date(String(row.expires_at)).getTime() <= Date.now()) return null;
  if (row.absolute_expires_at && new Date(String(row.absolute_expires_at)).getTime() <= Date.now()) {
    return null;
  }

  if (row.portal_type === 'platform_admin') {
    if (!row.mfa_verified_at) {
      return null;
    }
    const readPlatformState = async (exec: DbClient) =>
      exec
        .prepare(
          `SELECT p.account_status, p.employment_status, COALESCE(m.totp_enabled, 0) AS totp_enabled
           FROM users u
           LEFT JOIN platform_staff_profiles p ON p.user_id = u.id
           LEFT JOIN platform_mfa_credentials m ON m.user_id = u.id
           WHERE u.id = ? LIMIT 1`
        )
        .get(String(row.user_id)) as Promise<
        { account_status?: string; employment_status?: string; totp_enabled?: number } | undefined
      >;
    const pState =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(String(row.user_id), readPlatformState)
        : await readPlatformState(db);
    if (!pState || Number(pState.totp_enabled ?? 0) !== 1) {
      return null;
    }
    if (
      pState.account_status &&
      (String(pState.account_status) !== 'active' ||
        ['suspended', 'terminated'].includes(String(pState.employment_status || 'active')))
    ) {
      return null;
    }
  }

  if (row.employee_id && row.emp_status !== 'active') {
    return null;
  }
  if (row.rider_id && row.rider_status !== 'active') {
    return null;
  }

  const isTenantScopedSession =
    row.portal_type === 'staff' ||
    row.portal_type === 'ceo' ||
    Boolean(row.emp_business_id) ||
    Boolean(row.rider_business_id) ||
    Boolean(row.session_business_id);

  if (isTenantScopedSession) {
    if (
      String(row.business_status || '').toLowerCase() === 'archived' ||
      Number(row.disable_staff_login ?? 0) === 1 ||
      Number(row.full_lockdown ?? 0) === 1
    ) {
      await revokeSessionById(String(row.session_id)).catch(() => {});
      return null;
    }
  }

  let permissions: string[] = [];
  if (row.portal_type === 'ceo' && row.role === 'ceo') {
    permissions = [...ALL_PERMISSIONS];
  } else {
    if (typeof row.permissions_json === 'string') {
      try {
        const parsed = JSON.parse(row.permissions_json);
        if (Array.isArray(parsed)) permissions = parsed;
      } catch {
        permissions = [];
      }
    }
    const overrides = parsePermissionOverrides(row.permission_overrides_json);
    if (
      (row.role === 'manager' || row.role === 'branch_manager' || row.role === 'supervisor') &&
      !permissions.includes(PERMISSIONS.TABLES_MANAGE) &&
      !overrides.revokes.includes(PERMISSIONS.TABLES_MANAGE)
    ) {
      permissions = [...permissions, PERMISSIONS.TABLES_MANAGE];
    }
    if (overrides.grants.length > 0 || overrides.revokes.length > 0) {
      permissions = applyPermissionOverrides(permissions, overrides);
    }
  }
  if (row.rider_id && !permissions.includes(PERMISSIONS.RIDER_OPERATIONS)) {
    permissions = [...permissions, PERMISSIONS.RIDER_OPERATIONS];
  }

  let delegatedBranchIds: string[] = [];
  if (typeof row.delegated_branches_json === 'string') {
    try {
      const parsed = JSON.parse(row.delegated_branches_json);
      if (Array.isArray(parsed)) {
        delegatedBranchIds = Array.from(
          new Set(parsed.filter((b): b is string => typeof b === 'string' && b.trim().length > 0).map((b) => b.trim()))
        );
      }
    } catch {
      delegatedBranchIds = [];
    }
  }

  return {
    sessionId: String(row.session_id),
    userId: String(row.user_id),
    email: String(row.email),
    fullName: String(row.full_name),
    portalType: row.portal_type as 'customer' | 'staff' | 'ceo' | 'platform_admin',
    platformRole: (row.platform_role || null) as string | null,
    businessId: (row.emp_business_id || row.rider_business_id || row.session_business_id || null) as string | null,
    branchId: (row.emp_branch_id || row.rider_branch_id || row.session_branch_id || null) as string | null,
    delegatedBranchIds,
    departmentId: (row.department_id || null) as string | null,
    departmentType: (row.department_type || null) as string | null,
    departmentName: (row.department_name || null) as string | null,
    employeeId: (row.employee_id || null) as string | null,
    role: (row.role || (row.rider_id ? 'rider' : null)) as string | null,
    permissions,
    mustChangePassword: Number(row.must_change_password ?? 0) === 1,
    mfaVerifiedAt: row.mfa_verified_at ? String(row.mfa_verified_at) : null,
    portalScope: row.portal_scope ? String(row.portal_scope) : 'standard',
    customerId: (row.customer_id || null) as string | null,
    riderId: (row.rider_id || null) as string | null,
    riderType: (row.rider_type || null) as 'business_owned' | 'external_pool' | null,
    expiresAt: String(row.expires_at),
    absoluteExpiresAt: row.absolute_expires_at ? String(row.absolute_expires_at) : null,
  };
}

async function resolveActiveSessionPair(
  req?: NextRequest
): Promise<{ session: AuthSession; rawToken: string } | null> {
  const candidateCookies: string[] = [];
  if (req) {
    for (const c of req.cookies.getAll(SESSION_COOKIE_NAME)) {
      if (c?.value) candidateCookies.push(c.value);
    }
    const authHeader = req.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const bearer = authHeader.slice(7).trim();
      if (bearer) candidateCookies.push(bearer);
    }
  } else {
    const cookieStore = await cookies();
    for (const c of cookieStore.getAll(SESSION_COOKIE_NAME)) {
      if (c?.value) candidateCookies.push(c.value);
    }
  }

  const seenTokens = new Set<string>();
  for (const cookieVal of candidateCookies) {
    const rawToken = verifySessionCookie(cookieVal);
    if (!rawToken || seenTokens.has(rawToken)) continue;
    seenTokens.add(rawToken);
    const session = await resolveSessionFromRawToken(rawToken);
    if (session) {
      return { session, rawToken };
    }
  }
  return null;
}

export async function getCurrentSession(req?: NextRequest): Promise<AuthSession | null> {
  const resolved = await resolveActiveSessionPair(req);
  return resolved ? resolved.session : null;
}

/**
 * Slides an already-valid, unrevoked, unexpired session forward by the inactivity timeout window.
 * Strictly refuses to extend expired, revoked, or inactive sessions.
 */
export async function refreshActiveSession(req?: NextRequest): Promise<{
  session: AuthSession;
  signedCookie: string;
  expiresAt: string;
} | null> {
  const resolved = await resolveActiveSessionPair(req);
  if (!resolved) return null;

  const { session, rawToken } = resolved;
  const ttlMs = isBusinessInactivityManagedPortal(session.portalType)
    ? getSessionInactivityTimeoutMs()
    : session.portalType === 'platform_admin'
    ? PLATFORM_SESSION_IDLE_TIMEOUT_MS
    : SESSION_COOKIE_MAX_AGE_SECONDS * 1000;
  let nextExpiryMs = Date.now() + ttlMs;
  if (session.absoluteExpiresAt) {
    const absMs = new Date(session.absoluteExpiresAt).getTime();
    if (absMs <= Date.now()) return null;
    nextExpiryMs = Math.min(nextExpiryMs, absMs);
  }
  const nextExpiresAt = new Date(nextExpiryMs).toISOString();
  const now = new Date().toISOString();

  const db = await getDb();
  if (db.dialect === 'postgres') {
    const res = (await db
      .prepare(`SELECT public.auth_touch_or_revoke_session('refresh', ?, NULL, ?, ?) AS cnt`)
      .get(session.sessionId, nextExpiresAt, now)) as { cnt?: number } | undefined;
    if (Number(res?.cnt || 0) === 0) {
      return null;
    }
  } else {
    const upd = await db
      .prepare(`UPDATE sessions SET expires_at = ?, last_active_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(nextExpiresAt, now, session.sessionId);

    if (Number(upd.changes || 0) === 0) {
      return null;
    }
  }

  return {
    session: { ...session, expiresAt: nextExpiresAt },
    signedCookie: signSessionCookie(rawToken),
    expiresAt: nextExpiresAt,
  };
}

export async function requireSession(
  req?: NextRequest,
  options?: { allowPasswordChangeRequired?: boolean }
): Promise<AuthSession> {
  const session = await getCurrentSession(req);
  if (!session) {
    throw new AuthError('Authentication required', 401, 'UNAUTHORIZED');
  }
  if (session.mustChangePassword && !options?.allowPasswordChangeRequired) {
    throw new AuthError(
      'Password change required before accessing this resource',
      403,
      'PASSWORD_CHANGE_REQUIRED'
    );
  }
  return session;
}

export function requireTenantStaffSession(session: AuthSession): AuthSession & { businessId: string } {
  if (session.portalType === 'customer' || session.portalType === 'platform_admin' || !session.businessId || !session.employeeId) {
    throw new AuthError('Staff or management access required', 403, 'FORBIDDEN_PORTAL');
  }
  return session as AuthSession & { businessId: string };
}

export function requirePlatformAdminSession(
  session: AuthSession,
  options?: { requireSuperAdmin?: boolean; requireRootAdmin?: boolean }
): AuthSession {
  if (session.portalType !== 'platform_admin') {
    throw new AuthError('GNV Platform Administrator authorization required', 403, 'FORBIDDEN_PLATFORM_ADMIN');
  }
  if (!session.mfaVerifiedAt) {
    throw new AuthError('Mandatory TOTP MFA verification required', 403, 'MFA_VERIFICATION_REQUIRED');
  }
  if (options?.requireRootAdmin && session.platformRole !== 'root_admin') {
    throw new AuthError('GNV Root Admin role required for this action', 403, 'FORBIDDEN_ROOT_ADMIN');
  }
  if (options?.requireSuperAdmin && !['super_admin', 'root_admin'].includes(String(session.platformRole || ''))) {
    throw new AuthError('GNV Super Admin role required for this action', 403, 'FORBIDDEN_SUPER_ADMIN');
  }
  return session;
}

export async function persistSecurityAlert(
  businessId: string,
  writeAlert: (exec: DbClient) => Promise<void>
): Promise<void> {
  try {
    const db = await getDb();
    if (db.dialect === 'postgres') {
      await withTenantTransaction(businessId, writeAlert);
      return;
    }
    if (deferSqlitePostRollbackTask(writeAlert)) {
      return;
    }
    await writeAlert(db);
  } catch {
    // Never mask primary security response when telemetry persistence fails
  }
}

export async function requireCeoSession(
  session: AuthSession,
  db?: DbClient
): Promise<AuthSession & { businessId: string; employeeId: string }> {
  const tenantSession = requireTenantStaffSession(session);
  const client = db ?? (await getDb());

  const { authority, biz } =
    client.dialect === 'postgres' && !client.rlsContext
      ? await withTenantTransaction(tenantSession.businessId, async (tx) => {
          const auth = await getTrustedEmployeeAuthority(tx, tenantSession.userId, tenantSession.businessId);
          const businessRow = (await tx
            .prepare(`SELECT owner_user_id FROM businesses WHERE id = ? LIMIT 1`)
            .get(tenantSession.businessId)) as { owner_user_id: string | null } | undefined;
          return { authority: auth, biz: businessRow };
        })
      : {
          authority: await getTrustedEmployeeAuthority(client, tenantSession.userId, tenantSession.businessId),
          biz: (await client
            .prepare(`SELECT owner_user_id FROM businesses WHERE id = ? LIMIT 1`)
            .get(tenantSession.businessId)) as { owner_user_id: string | null } | undefined,
        };

  const ownerVerified = Boolean(
    biz?.owner_user_id && String(biz.owner_user_id) === String(tenantSession.userId)
  );

  if (!isCeoAuthority(session) || !authority.isCeo || !ownerVerified) {
    await persistSecurityAlert(tenantSession.businessId, async (exec) => {
      await exec
        .prepare(
          `INSERT INTO loss_prevention_alerts
           (id, business_id, branch_id, department_id, employee_user_id, alert_type, risk_level, explanation)
           VALUES (?, ?, ?, ?, ?, 'role_escalation_attempt', 'high', ?)`
        )
        .run(
          newId('lpa'),
          tenantSession.businessId,
          tenantSession.branchId,
          tenantSession.departmentId,
          tenantSession.userId,
          `Non-owner user ${tenantSession.fullName} (role=${authority.role}, portal=${authority.portalType}) attempted to access a CEO-exclusive endpoint.`
        );
    });
    throw new AuthError('Verified Business Owner / CEO authority required', 403, 'FORBIDDEN_CEO_ONLY');
  }

  return tenantSession as AuthSession & { businessId: string; employeeId: string };
}

export function requireManagementSession(session: AuthSession): AuthSession & { businessId: string } {
  const tenantSession = requireTenantStaffSession(session);
  const hasValidCeoAuthority = isCeoAuthority(session);
  const hasNonCeoManagementRole = session.role !== 'ceo' && isManagementRole(session.role);
  if (!hasValidCeoAuthority && !hasNonCeoManagementRole) {
    throw new AuthError('CEO or manager authorization required', 403, 'FORBIDDEN_ROLE');
  }
  return tenantSession;
}

export function requireRiderSession(
  session: AuthSession
): AuthSession & { riderId: string; riderType: 'business_owned' | 'external_pool' } {
  if (!session.riderId || !session.riderType || !session.permissions.includes(PERMISSIONS.RIDER_OPERATIONS)) {
    throw new AuthError('Active rider authorization required', 403, 'FORBIDDEN_RIDER_PORTAL');
  }
  return session as AuthSession & { riderId: string; riderType: 'business_owned' | 'external_pool' };
}

export function requireAccountantSession(session: AuthSession): AuthSession & { businessId: string } {
  const tenantSession = requireTenantStaffSession(session);
  const hasExplicitAccountingPerm =
    session.permissions.includes(PERMISSIONS.ACCOUNTANT_PORTAL) ||
    session.permissions.includes(PERMISSIONS.ACCOUNTING_MANAGE);
  const allowed = isCeoAuthority(session) || hasExplicitAccountingPerm;
  if (!allowed) {
    throw new AuthError('Accountant or executive management authorization required', 403, 'FORBIDDEN_PORTAL');
  }
  return tenantSession;
}

export function hasPermission(session: AuthSession, permission: Permission): boolean {
  if (isCeoAuthority(session)) return true;
  return session.permissions.includes(permission);
}

export interface TrustedEmployeeAuthority {
  userId: string;
  employeeId: string;
  businessId: string;
  branchId: string;
  delegatedBranchIds: string[];
  departmentId: string | null;
  portalType: 'staff' | 'ceo';
  role: StaffRole;
  permissions: Permission[];
  permissionsSet: Set<Permission>;
  isCeo: boolean;
}

/**
 * Loads the caller's authoritative employee role, branch scope, and permissions
 * directly from trusted user/employee database records.
 */
export async function getTrustedEmployeeAuthority(
  db: DbClient,
  userId: string,
  businessId: string
): Promise<TrustedEmployeeAuthority> {
  if (db.dialect === 'postgres' && !db.rlsContext) {
    return withTenantTransaction(businessId, (tx) => getTrustedEmployeeAuthority(tx, userId, businessId));
  }
  const row = (await db
    .prepare(
      `SELECT u.id AS user_id, u.portal_type, u.is_active AS user_active,
              e.id AS employee_id, e.business_id, e.branch_id, e.delegated_branches_json, e.department_id,
              e.role, e.permissions_json, e.permission_overrides_json, e.status AS emp_status
       FROM employees e
       JOIN users u ON u.id = e.user_id
       WHERE e.user_id = ? AND e.business_id = ?
       LIMIT 1`
    )
    .get(userId, businessId)) as Record<string, unknown> | undefined;

  if (!row || !row.user_active || row.emp_status !== 'active') {
    throw new AuthError('Active employee authorization record not found', 403, 'FORBIDDEN_PORTAL');
  }

  const portalType = String(row.portal_type || '');
  if (portalType !== 'staff' && portalType !== 'ceo') {
    throw new AuthError('Invalid tenant staff portal type', 403, 'FORBIDDEN_PORTAL');
  }

  const rawRole = String(row.role || '');
  if (!isValidStaffRole(rawRole)) {
    throw new AuthError('Invalid employee role configuration', 403, 'FORBIDDEN_ROLE');
  }

  const isCeo = portalType === 'ceo' && rawRole === 'ceo';
  let permissions: Permission[] = [];
  if (isCeo) {
    permissions = [...ALL_PERMISSIONS];
  } else {
    if (typeof row.permissions_json === 'string') {
      try {
        const parsed = JSON.parse(row.permissions_json);
        if (Array.isArray(parsed)) {
          permissions = parsed.filter((p): p is Permission => typeof p === 'string') as Permission[];
        }
      } catch {
        permissions = [];
      }
    }
    const overrides = parsePermissionOverrides(row.permission_overrides_json);
    if (
      (rawRole === 'manager' || rawRole === 'branch_manager' || rawRole === 'supervisor') &&
      !permissions.includes(PERMISSIONS.TABLES_MANAGE) &&
      !overrides.revokes.includes(PERMISSIONS.TABLES_MANAGE)
    ) {
      permissions = [...permissions, PERMISSIONS.TABLES_MANAGE];
    }
    if (overrides.grants.length > 0 || overrides.revokes.length > 0) {
      permissions = applyPermissionOverrides(permissions, overrides);
    }
  }

  let delegatedBranchIds: string[] = [];
  if (typeof row.delegated_branches_json === 'string') {
    try {
      const parsed = JSON.parse(row.delegated_branches_json);
      if (Array.isArray(parsed)) {
        delegatedBranchIds = Array.from(
          new Set(parsed.filter((b): b is string => typeof b === 'string' && b.trim().length > 0).map((b) => b.trim()))
        );
      }
    } catch {
      delegatedBranchIds = [];
    }
  }

  return {
    userId: String(row.user_id),
    employeeId: String(row.employee_id),
    businessId: String(row.business_id),
    branchId: String(row.branch_id || ''),
    delegatedBranchIds,
    departmentId: row.department_id ? String(row.department_id) : null,
    portalType,
    role: rawRole,
    permissions,
    permissionsSet: new Set(permissions),
    isCeo,
  };
}

export function requirePermission(session: AuthSession, permission: Permission): void {
  if (!hasPermission(session, permission)) {
    throw new AuthError(`Missing required permission: ${permission}`, 403, 'FORBIDDEN_PERMISSION');
  }
}

export function assertNotCeoOperationalWrite(
  session: AuthSession,
  operationDescription = 'perform routine operational modifications'
): void {
  if (isCeoAuthority(session)) {
    throw new AuthError(
      `CEO portal is restricted to executive monitoring and approvals. CEO cannot directly ${operationDescription}; delegate operational execution to an authorized manager or department staff.`,
      403,
      'CEO_MONITORING_ONLY'
    );
  }
}

export async function assertSameBusinessOrAlert(
  session: AuthSession,
  targetBusinessId: string,
  contextDescription: string
): Promise<void> {
  if (!session.businessId || session.businessId === targetBusinessId) {
    if (!session.businessId) {
      throw new AuthError('Tenant context missing', 403, 'FORBIDDEN_TENANT');
    }
    return;
  }

  await persistSecurityAlert(session.businessId, async (db) => {
    await db
      .prepare(
        `INSERT INTO loss_prevention_alerts
         (id, business_id, branch_id, department_id, employee_user_id, alert_type, risk_level, explanation)
         VALUES (?, ?, ?, ?, ?, 'cross_tenant_attempt', 'critical', ?)`
      )
      .run(
        newId('lpa'),
        session.businessId,
        session.branchId,
        session.departmentId,
        session.userId,
        `Staff member ${session.fullName} attempted cross-tenant access (${contextDescription}) targeting business ${targetBusinessId}.`
      );
  });

  throw new AuthError('Cross-business data access is strictly prohibited', 403, 'FORBIDDEN_TENANT');
}

export async function assertDepartmentAccessOrAlert(
  session: AuthSession,
  targetDepartmentId: string,
  contextDescription: string
): Promise<void> {
  if (isCeoAuthority(session) || (session.role !== 'ceo' && isManagementRole(session.role))) return;
  if (session.departmentId === targetDepartmentId) return;

  if (session.businessId) {
    await persistSecurityAlert(session.businessId, async (db) => {
      await db
        .prepare(
          `INSERT INTO loss_prevention_alerts
           (id, business_id, branch_id, department_id, employee_user_id, alert_type, risk_level, explanation)
           VALUES (?, ?, ?, ?, ?, 'cross_department_attempt', 'high', ?)`
        )
        .run(
          newId('lpa'),
          session.businessId,
          session.branchId,
          session.departmentId,
          session.userId,
          `Employee ${session.fullName} (Dept: ${session.departmentId ?? 'none'}) attempted unauthorized access to department ${targetDepartmentId} (${contextDescription}).`
        );
    });
  }

  throw new AuthError('Access restricted to your assigned department', 403, 'FORBIDDEN_DEPARTMENT');
}

export type AuthorizedBranchScope = 'ALL' | Set<string>;

export function getAuthorizedBranchIds(
  caller: {
    portalType?: string | null;
    role?: string | null;
    permissions?: string[];
    branchId?: string | null;
    delegatedBranchIds?: string[];
  },
  options?: { allowCentralAccounting?: boolean }
): AuthorizedBranchScope {
  if (isCompanyWideManagementRole(caller)) {
    return 'ALL';
  }
  if (options?.allowCentralAccounting && isCentralAccountingAuthority(caller)) {
    return 'ALL';
  }
  const set = new Set<string>();
  if (caller.branchId && String(caller.branchId).trim()) {
    set.add(String(caller.branchId).trim());
  }
  if (Array.isArray(caller.delegatedBranchIds)) {
    for (const id of caller.delegatedBranchIds) {
      if (typeof id === 'string' && id.trim()) {
        set.add(id.trim());
      }
    }
  }
  return set;
}

export function isBranchAuthorized(
  caller: {
    portalType?: string | null;
    role?: string | null;
    permissions?: string[];
    branchId?: string | null;
    delegatedBranchIds?: string[];
  },
  targetBranchId: string | null | undefined,
  options?: { allowCentralAccounting?: boolean }
): boolean {
  if (!targetBranchId) return false;
  const scope = getAuthorizedBranchIds(caller, options);
  return scope === 'ALL' || scope.has(targetBranchId);
}

export async function assertBranchAccessOrAlert(
  session: AuthSession,
  targetBranchId: string | null | undefined,
  contextDescription: string,
  options?: { allowCentralAccounting?: boolean; tx?: DbClient }
): Promise<void> {
  if (!session.businessId) {
    throw new AuthError('Tenant context missing', 403, 'FORBIDDEN_TENANT');
  }
  const tenantBusinessId = session.businessId;
  const branchId = targetBranchId ? String(targetBranchId).trim() : '';
  if (!branchId) {
    throw new AuthError('Branch selection is required for this operation.', 400, 'BRANCH_REQUIRED');
  }
  const exec = options?.tx ?? (await getDb());
  const branchRow = (await exec
    .prepare(`SELECT id, business_id FROM branches WHERE id = ? LIMIT 1`)
    .get(branchId)) as { id: string; business_id: string } | undefined;
  if (branchRow && String(branchRow.business_id) !== session.businessId) {
    await assertSameBusinessOrAlert(session, String(branchRow.business_id), contextDescription);
  }
  if (isBranchAuthorized(session, branchId, options)) {
    return;
  }

  const writeAlert = async (exec: DbClient) => {
    await exec
      .prepare(
        `INSERT INTO loss_prevention_alerts
         (id, business_id, branch_id, department_id, employee_user_id, alert_type, risk_level, explanation)
         VALUES (?, ?, ?, ?, ?, 'cross_branch_attempt', 'high', ?)`
      )
      .run(
        newId('lpa'),
        session.businessId,
        session.branchId,
        session.departmentId,
        session.userId,
        `User ${session.fullName} (Branch: ${session.branchId ?? 'none'}) attempted unauthorized branch access targeting ${branchId} (${contextDescription}).`
      );
  };

  await persistSecurityAlert(tenantBusinessId, writeAlert);

  throw new AuthError('Access restricted to your assigned branch(es)', 403, 'FORBIDDEN_BRANCH');
}

export async function resolveScopedBranchFilter(
  session: AuthSession,
  requestedBranchId: string | null | undefined,
  contextDescription: string,
  options?: { allowCentralAccounting?: boolean; tx?: DbClient }
): Promise<{ allBranches: boolean; branchIds: string[] }> {
  const normalized = requestedBranchId ? String(requestedBranchId).trim() : '';
  if (normalized) {
    await assertBranchAccessOrAlert(session, normalized, contextDescription, options);
    return { allBranches: false, branchIds: [normalized] };
  }
  const scope = getAuthorizedBranchIds(session, options);
  if (scope === 'ALL') {
    return { allBranches: true, branchIds: [] };
  }
  if (scope.size === 0) {
    throw new AuthError('No authorized branch is assigned to your account.', 403, 'FORBIDDEN_BRANCH');
  }
  return { allBranches: false, branchIds: Array.from(scope) };
}

export function buildSqlBranchFilter(columnExpr: string, filter: { allBranches: boolean; branchIds: string[] }): {
  clause: string;
  args: string[];
} {
  if (filter.allBranches) {
    return { clause: '', args: [] };
  }
  if (filter.branchIds.length === 1) {
    return { clause: `AND ${columnExpr} = ?`, args: [filter.branchIds[0]] };
  }
  return {
    clause: `AND ${columnExpr} IN (${filter.branchIds.map(() => '?').join(', ')})`,
    args: [...filter.branchIds],
  };
}

export async function revokeSessionById(sessionId: string): Promise<void> {
  const db = await getDb();
  if (db.dialect === 'postgres' && !db.rlsContext) {
    await db.prepare(`SELECT public.auth_touch_or_revoke_session('revoke_by_id', ?, NULL, NULL, NULL)`).get(sessionId);
    return;
  }
  await db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE id = ?`).run(sessionId);
}

/**
 * Revokes all active sessions for a user inside an existing DB client or transaction.
 */
export async function revokeAllSessionsForUser(executor: DbClient, userId: string): Promise<void> {
  if (executor.dialect === 'postgres' && !executor.rlsContext) {
    await executor.prepare(`SELECT public.auth_touch_or_revoke_session('revoke_all_for_user', NULL, ?, NULL, NULL)`).get(userId);
    return;
  }
  await executor
    .prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL`)
    .run(userId);
}
