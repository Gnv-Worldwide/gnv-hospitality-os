import { newId, nowIso, withPlatformAdminTransaction, type DbClient } from '@/lib/db/client';

export interface LoginUserLookupRow {
  id: string;
  email: string;
  phone: string;
  password_hash: string;
  full_name: string;
  portal_type: string;
  platform_role: string | null;
  is_active: number;
  email_verified: number;
  email_verified_at: string | null;
  must_change_password: number;
  business_id: string | null;
  branch_id: string | null;
  department_id: string | null;
  department_type: string | null;
  department_name: string | null;
  employee_id: string | null;
  emp_role: string | null;
  emp_status: string | null;
  customer_id: string | null;
  rider_id: string | null;
  rider_type: string | null;
  rider_business_id: string | null;
  rider_branch_id: string | null;
  rider_status: string | null;
  business_status: string | null;
  disable_staff_login: number;
  full_lockdown: number;
  platform_account_status: string | null;
  platform_employment_status: string | null;
}

export interface OtpUserLookupRow {
  id: string;
  email: string;
  full_name: string;
  portal_type: string;
  is_active: number;
  email_verified: number;
}

export interface UserPasswordStateRow {
  id: string;
  email: string;
  full_name: string;
  portal_type: string;
  is_active: number;
  email_verified: number;
  must_change_password: number;
  password_hash: string;
}

/**
 * Checks whether an email already belongs to any account (boolean only).
 */
export async function checkEmailExistsRpc(db: DbClient, email: string): Promise<boolean> {
  const norm = email.trim().toLowerCase();
  if (!norm) return false;
  if (db.dialect === 'postgres') {
    const row = (await db
      .prepare(`SELECT public.auth_check_email_exists(?) AS exists_flag`)
      .get(norm)) as { exists_flag?: boolean } | undefined;
    return Boolean(row?.exists_flag);
  }
  const existing = await db.prepare(`SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1`).get(norm);
  return Boolean(existing);
}

/**
 * Pre-auth login user lookup via restricted PostgreSQL SECURITY DEFINER RPC.
 */
export async function lookupLoginUserByEmailRpc(
  db: DbClient,
  email: string
): Promise<LoginUserLookupRow | undefined> {
  const norm = email.trim().toLowerCase();
  if (!norm) return undefined;
  if (db.dialect === 'postgres') {
    return (await db
      .prepare(`SELECT * FROM public.auth_lookup_login_user_by_email(?)`)
      .get(norm)) as LoginUserLookupRow | undefined;
  }
  return (await db
    .prepare(
      `SELECT u.id, u.email, u.phone, u.password_hash, u.full_name, u.portal_type, u.platform_role,
              u.is_active, u.email_verified, u.email_verified_at, COALESCE(u.must_change_password, 0) AS must_change_password,
              e.business_id, e.branch_id, e.department_id, d.type AS department_type, d.name AS department_name,
              e.id AS employee_id, e.role AS emp_role, e.status AS emp_status,
              c.id AS customer_id,
              rd.id AS rider_id, rd.rider_type, rd.business_id AS rider_business_id, rd.branch_id AS rider_branch_id, rd.account_status AS rider_status,
              b.status AS business_status, COALESCE(br.disable_staff_login, 0) AS disable_staff_login, COALESCE(br.full_lockdown, 0) AS full_lockdown,
              psp.account_status AS platform_account_status, psp.employment_status AS platform_employment_status
       FROM users u
       LEFT JOIN employees e ON e.user_id = u.id
       LEFT JOIN departments d ON d.id = e.department_id
       LEFT JOIN customers c ON c.user_id = u.id
       LEFT JOIN riders rd ON rd.user_id = u.id
       LEFT JOIN businesses b ON b.id = COALESCE(e.business_id, rd.business_id)
       LEFT JOIN business_restrictions br ON br.business_id = b.id
       LEFT JOIN platform_staff_profiles psp ON psp.user_id = u.id
       WHERE LOWER(u.email) = ? LIMIT 1`
    )
    .get(norm)) as LoginUserLookupRow | undefined;
}

export async function lookupUserForOtpRpc(
  db: DbClient,
  email: string
): Promise<OtpUserLookupRow | undefined> {
  const norm = email.trim().toLowerCase();
  if (!norm) return undefined;
  if (db.dialect === 'postgres') {
    return (await db
      .prepare(`SELECT * FROM public.auth_lookup_user_for_otp(?)`)
      .get(norm)) as OtpUserLookupRow | undefined;
  }
  return (await db
    .prepare(
      `SELECT id, email, full_name, portal_type, is_active, email_verified
       FROM users WHERE LOWER(email) = ? LIMIT 1`
    )
    .get(norm)) as OtpUserLookupRow | undefined;
}

export async function getUserPasswordStateRpc(
  db: DbClient,
  userId: string
): Promise<UserPasswordStateRow | undefined> {
  if (db.dialect === 'postgres' && !db.rlsContext) {
    return (await db
      .prepare(`SELECT * FROM public.auth_get_user_password_state(?)`)
      .get(userId)) as UserPasswordStateRow | undefined;
  }
  return (await db
    .prepare(
      `SELECT id, email, full_name, portal_type, is_active, email_verified, COALESCE(must_change_password, 0) AS must_change_password, password_hash
       FROM users WHERE id = ? LIMIT 1`
    )
    .get(userId)) as UserPasswordStateRow | undefined;
}

export async function updateUserPasswordAndRevokeSessionsRpc(
  db: DbClient,
  params: {
    userId: string;
    newPasswordHash: string;
    clearMustChange?: boolean;
    revokeSessions?: boolean;
    markEmailVerified?: boolean;
  }
): Promise<boolean> {
  const clearMustChange = params.clearMustChange ?? true;
  const revokeSessions = params.revokeSessions ?? true;
  const now = nowIso();

  if (db.dialect === 'postgres' && !db.rlsContext) {
    const res = (await db
      .prepare(`SELECT public.auth_update_user_password(?, ?, ?, ?) AS ok`)
      .get(params.userId, params.newPasswordHash, clearMustChange, revokeSessions)) as
      | { ok?: boolean }
      | undefined;
    if (params.markEmailVerified) {
      await db.prepare(`SELECT * FROM public.auth_mark_user_email_verified(?)`).get(params.userId);
    }
    return Boolean(res?.ok);
  }

  await db
    .prepare(
      `UPDATE users
       SET password_hash = ?,
           must_change_password = CASE WHEN ? = 1 THEN 0 ELSE must_change_password END,
           password_changed_at = ?,
           email_verified = CASE WHEN ? = 1 THEN 1 ELSE email_verified END,
           email_verified_at = CASE WHEN ? = 1 THEN COALESCE(email_verified_at, ?) ELSE email_verified_at END,
           updated_at = ?
       WHERE id = ?`
    )
    .run(
      params.newPasswordHash,
      clearMustChange ? 1 : 0,
      now,
      params.markEmailVerified ? 1 : 0,
      params.markEmailVerified ? 1 : 0,
      now,
      now,
      params.userId
    );
  if (revokeSessions) {
    await db
      .prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
      .run(now, params.userId);
  }
  return true;
}

export async function markUserEmailVerifiedRpc(
  db: DbClient,
  userId: string
): Promise<{
  user_id: string;
  email: string;
  full_name: string;
  portal_type: string;
  business_id: string | null;
} | undefined> {
  if (db.dialect === 'postgres' && !db.rlsContext) {
    return (await db
      .prepare(`SELECT * FROM public.auth_mark_user_email_verified(?)`)
      .get(userId)) as
      | {
          user_id: string;
          email: string;
          full_name: string;
          portal_type: string;
          business_id: string | null;
        }
      | undefined;
  }
  const now = nowIso();
  await db
    .prepare(`UPDATE users SET email_verified = 1, email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? WHERE id = ?`)
    .run(now, now, userId);
  return (await db
    .prepare(
      `SELECT u.id AS user_id, u.email, u.full_name, u.portal_type,
              COALESCE(b.id, e.business_id) AS business_id
       FROM users u
       LEFT JOIN employees e ON e.user_id = u.id
       LEFT JOIN businesses b ON b.owner_user_id = u.id
       WHERE u.id = ? LIMIT 1`
    )
    .get(userId)) as
    | {
        user_id: string;
        email: string;
        full_name: string;
        portal_type: string;
        business_id: string | null;
      }
    | undefined;
}

export async function registerCustomerAccountRpc(
  db: DbClient,
  params: {
    userId: string;
    customerId: string;
    customerRef: string;
    email: string;
    phone: string;
    phoneNormalized: string;
    passwordHash: string;
    fullName: string;
    emailVerified?: boolean;
  }
): Promise<void> {
  const emailVerifiedInt = params.emailVerified === false ? 0 : 1;
  if (db.dialect === 'postgres') {
    await db
      .prepare(`SELECT public.auth_register_customer_account(?, ?, ?, ?, ?, ?, ?, ?)`)
      .get(
        params.userId,
        params.customerId,
        params.customerRef,
        params.email,
        params.phoneNormalized || params.phone,
        params.passwordHash,
        params.fullName,
        emailVerifiedInt
      );
    return;
  }

  const { withTransaction } = await import('@/lib/db/client');
  const verifiedAt = emailVerifiedInt === 1 ? nowIso() : null;
  await withTransaction(async (tx) => {
    await tx
      .prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, email_verified_at)
         VALUES (?, ?, ?, ?, ?, 'customer', ?, ?)`
      )
      .run(
        params.userId,
        params.email,
        params.phone,
        params.passwordHash,
        params.fullName,
        emailVerifiedInt,
        verifiedAt
      );

    await tx
      .prepare(
        `INSERT INTO customers (id, customer_ref, user_id, full_name, email, phone, phone_normalized)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.customerId,
        params.customerRef,
        params.userId,
        params.fullName,
        params.email,
        params.phone,
        params.phoneNormalized
      );
  });
}

export async function lookupPlatformMfaUserRpc(
  db: DbClient,
  userId: string
): Promise<{
  id: string;
  email: string;
  full_name: string;
  portal_type: string;
  platform_role: string | null;
  is_active: number;
} | undefined> {
  if (db.dialect === 'postgres' && !db.rlsContext) {
    return (await db
      .prepare(`SELECT * FROM public.auth_lookup_platform_mfa_user(?)`)
      .get(userId)) as
      | {
          id: string;
          email: string;
          full_name: string;
          portal_type: string;
          platform_role: string | null;
          is_active: number;
        }
      | undefined;
  }
  return (await db
    .prepare(`SELECT id, email, full_name, portal_type, platform_role, is_active FROM users WHERE id = ? LIMIT 1`)
    .get(userId)) as
    | {
        id: string;
        email: string;
        full_name: string;
        portal_type: string;
        platform_role: string | null;
        is_active: number;
      }
    | undefined;
}

export async function recordSystemAuthAuditLogRpc(
  db: DbClient,
  params: {
    branchId?: string | null;
    departmentId?: string | null;
    actorUserId?: string | null;
    actorName: string;
    action: string;
    entityType: string;
    entityId: string;
    previousValue?: unknown;
    newValue?: unknown;
    deviceInfo?: string;
    ipAddress?: string;
  }
): Promise<string> {
  const id = newId('aud');
  if (db.dialect === 'postgres' && (!db.rlsContext || db.rlsContext === 'customer' || db.rlsContext === 'rider')) {
    await db
      .prepare(
        `SELECT public.auth_record_system_audit_log(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .get(
        id,
        params.branchId ?? null,
        params.departmentId ?? null,
        params.actorUserId ?? null,
        params.actorName,
        params.action,
        params.entityType,
        params.entityId,
        params.previousValue !== undefined ? JSON.stringify(params.previousValue) : null,
        params.newValue !== undefined ? JSON.stringify(params.newValue) : null,
        params.deviceInfo ?? '',
        params.ipAddress ?? ''
      );
    return id;
  }

  await db
    .prepare(
      `INSERT INTO audit_logs
       (id, business_id, branch_id, department_id, actor_user_id, actor_name, action, entity_type, entity_id, previous_value_json, new_value_json, device_info, ip_address)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.branchId ?? null,
      params.departmentId ?? null,
      params.actorUserId ?? null,
      params.actorName,
      params.action,
      params.entityType,
      params.entityId,
      params.previousValue !== undefined ? JSON.stringify(params.previousValue) : null,
      params.newValue !== undefined ? JSON.stringify(params.newValue) : null,
      params.deviceInfo ?? '',
      params.ipAddress ?? ''
    );
  return id;
}

export async function lookupOnboardingRegistrationReceiptRpc(
  db: DbClient,
  idempotencyKey: string
): Promise<{ response_json: string } | undefined> {
  if (!idempotencyKey) return undefined;
  if (db.dialect === 'postgres' && !db.rlsContext) {
    const row = (await db
      .prepare(`SELECT public.onboarding_lookup_registration_receipt(?) AS response_json`)
      .get(idempotencyKey)) as { response_json: string | null } | undefined;
    return row?.response_json ? { response_json: row.response_json } : undefined;
  }
  return (await db
    .prepare(
      `SELECT response_json FROM sync_receipts
       WHERE client_tx_id = ? AND entity_type = 'business_registration'
       LIMIT 1`
    )
    .get(idempotencyKey)) as { response_json: string } | undefined;
}

/**
 * Helper to execute platform summary / discovery queries safely under PG
 * `withPlatformAdminTransaction` while preserving direct SQLite test mocks.
 */
export async function withPlatformReadOrWrite<T>(
  db: DbClient,
  actorUserId: string,
  fn: (tx: DbClient) => Promise<T>
): Promise<T> {
  if (db.dialect === 'postgres' && !db.rlsContext) {
    return withPlatformAdminTransaction(actorUserId, fn);
  }
  return fn(db);
}
