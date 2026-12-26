import crypto from 'node:crypto';
import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { getAuthSecret, isWeakOrPlaceholderSecret } from '@/lib/auth/crypto';
import { recordAuditLog } from '@/lib/domain/audit';
import { DomainError, safeJsonParse } from '@/lib/utils/format';

function isBuildPhase(): boolean {
  return process.env.NEXT_PHASE === 'phase-production-build';
}

function getLicenceSigningSecret(): string {
  const dedicated = process.env.LICENCE_SIGNING_SECRET?.trim();
  if (dedicated) {
    if (
      process.env.NODE_ENV === 'production' &&
      !isBuildPhase() &&
      (isWeakOrPlaceholderSecret(dedicated) ||
        dedicated === 'gnv-hospitality-licence-signing-key-change-in-production')
    ) {
      throw new Error(
        'SECURITY ERROR: LICENCE_SIGNING_SECRET must be set to a strong non-default secret (>=16 chars) in production.'
      );
    }
    return dedicated;
  }
  return getAuthSecret();
}

function getPreviousLicenceSigningSecret(): string | null {
  const prev = process.env.LICENCE_SIGNING_SECRET_PREVIOUS?.trim();
  if (!prev || isWeakOrPlaceholderSecret(prev)) return null;
  if (prev === 'gnv-hospitality-licence-signing-key-change-in-production') return null;
  return prev;
}

function computeDigestWithSecret(
  params: {
    businessId: string;
    subscriptionId: string;
    licenceNumber: string;
    expiresAt: string | null;
    authorizedStaff: number;
    authorizedBranches: number;
  },
  secret: string
): string {
  const payload = [
    params.businessId,
    params.subscriptionId,
    params.licenceNumber,
    params.expiresAt || 'none',
    String(params.authorizedStaff),
    String(params.authorizedBranches),
  ].join('|');
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function hexDigestsMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(String(actual || '').trim().toLowerCase(), 'utf8');
  const b = Buffer.from(String(expected || '').trim().toLowerCase(), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export type LicenceStatus =
  | 'pending'
  | 'active'
  | 'expiring_soon'
  | 'grace_period'
  | 'expired'
  | 'suspended'
  | 'cancelled';

export function computeLicenceVerificationHash(params: {
  businessId: string;
  subscriptionId: string;
  licenceNumber: string;
  expiresAt: string | null;
  authorizedStaff: number;
  authorizedBranches: number;
}): string {
  return computeDigestWithSecret(params, getLicenceSigningSecret());
}

export async function generateNextLicenceNumber(db: DbClient, year?: number): Promise<string> {
  const targetYear = year || new Date().getUTCFullYear();
  const prefix = `GNV-HM-${targetYear}-`;

  if (db.dialect === 'postgres') {
    const ctx = (await db
      .prepare(`SELECT NULLIF(current_setting('app.current_business_id', true), '') AS biz`)
      .get()) as { biz?: string | null } | undefined;
    if (ctx?.biz) {
      // Inside a strict tenant RLS transaction, global licence sequences from other tenants are hidden.
      return `${prefix}${crypto.randomInt(10000, 100000)}`;
    }
  }

  const rows = (await db
    .prepare(`SELECT licence_number FROM licences WHERE licence_number LIKE ? ORDER BY licence_number DESC LIMIT 20`)
    .all(`${prefix}%`)) as Array<{ licence_number: string }>;

  let maxSeq = 0;
  for (const r of rows) {
    const suffix = r.licence_number.slice(prefix.length);
    const num = Number.parseInt(suffix, 10);
    if (Number.isFinite(num) && num > maxSeq) maxSeq = num;
  }
  const nextSeq = String(maxSeq + 1).padStart(5, '0');
  return `${prefix}${nextSeq}`;
}

export async function issueOrUpdateLicenceForSubscription(
  db: DbClient,
  params: {
    businessId: string;
    subscriptionId: string;
    planName: string;
    expiresAt: string | null;
    status: LicenceStatus;
    authorizedStaff: number;
    authorizedBranches: number;
    features: string[];
    issuedByUserId?: string | null;
    notes?: string;
  }
): Promise<{ id: string; licenceNumber: string; status: LicenceStatus }> {
  const existing = (await db
    .prepare(`SELECT * FROM licences WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
    .get(params.businessId)) as Record<string, unknown> | undefined;

  const now = nowIso();
  const licenceNumber = existing ? String(existing.licence_number) : await generateNextLicenceNumber(db);
  const verificationHash = computeLicenceVerificationHash({
    businessId: params.businessId,
    subscriptionId: params.subscriptionId,
    licenceNumber,
    expiresAt: params.expiresAt,
    authorizedStaff: params.authorizedStaff,
    authorizedBranches: params.authorizedBranches,
  });

  if (existing) {
    const licenceId = String(existing.id);
    await db
      .prepare(
        `UPDATE licences
         SET subscription_id = ?, plan_name = ?, expires_at = ?, status = ?,
             authorized_staff = ?, authorized_branches = ?, features_json = ?,
             verification_hash = ?, issued_by_user_id = COALESCE(?, issued_by_user_id),
             notes = CASE WHEN ? != '' THEN ? ELSE notes END, updated_at = ?
         WHERE id = ?`
      )
      .run(
        params.subscriptionId,
        params.planName,
        params.expiresAt,
        params.status,
        params.authorizedStaff,
        params.authorizedBranches,
        JSON.stringify(params.features),
        verificationHash,
        params.issuedByUserId ?? null,
        params.notes || '',
        params.notes || '',
        now,
        licenceId
      );
    return { id: licenceId, licenceNumber, status: params.status };
  }

  const licenceId = newId('lic');
  const inPgTenantTx =
    db.dialect === 'postgres' &&
    Boolean(
      (
        (await db
          .prepare(`SELECT NULLIF(current_setting('app.current_business_id', true), '') AS biz`)
          .get()) as { biz?: string | null } | undefined
      )?.biz
    );

  if (inPgTenantTx) {
    let candidateNum = licenceNumber;
    let candidateHash = verificationHash;
    for (let attempt = 0; attempt < 5; attempt++) {
      await db.prepare('SAVEPOINT sp_lic_insert').run();
      try {
        await db
          .prepare(
            `INSERT INTO licences
             (id, business_id, subscription_id, licence_number, plan_name, issued_at, expires_at, status,
              authorized_staff, authorized_branches, features_json, verification_hash, issued_by_user_id, notes, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            licenceId,
            params.businessId,
            params.subscriptionId,
            candidateNum,
            params.planName,
            now,
            params.expiresAt,
            params.status,
            params.authorizedStaff,
            params.authorizedBranches,
            JSON.stringify(params.features),
            candidateHash,
            params.issuedByUserId ?? null,
            params.notes || '',
            now,
            now
          );
        await db.prepare('RELEASE SAVEPOINT sp_lic_insert').run();
        return { id: licenceId, licenceNumber: candidateNum, status: params.status };
      } catch (err) {
        await db.prepare('ROLLBACK TO SAVEPOINT sp_lic_insert').run();
        await db.prepare('RELEASE SAVEPOINT sp_lic_insert').run();
        const pgErr = err as { code?: string; constraint?: string; message?: string };
        const isLicConflict =
          pgErr?.code === '23505' &&
          (`${pgErr.constraint || ''} ${pgErr.message || ''}`.toLowerCase().includes('licence_number'));
        if (!isLicConflict || attempt === 4) {
          throw err;
        }
        const yr = new Date().getUTCFullYear();
        candidateNum = `GNV-HM-${yr}-${crypto.randomInt(10000, 100000)}`;
        candidateHash = computeLicenceVerificationHash({
          businessId: params.businessId,
          subscriptionId: params.subscriptionId,
          licenceNumber: candidateNum,
          expiresAt: params.expiresAt,
          authorizedStaff: params.authorizedStaff,
          authorizedBranches: params.authorizedBranches,
        });
      }
    }
  }

  await db
    .prepare(
      `INSERT INTO licences
       (id, business_id, subscription_id, licence_number, plan_name, issued_at, expires_at, status,
        authorized_staff, authorized_branches, features_json, verification_hash, issued_by_user_id, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      licenceId,
      params.businessId,
      params.subscriptionId,
      licenceNumber,
      params.planName,
      now,
      params.expiresAt,
      params.status,
      params.authorizedStaff,
      params.authorizedBranches,
      JSON.stringify(params.features),
      verificationHash,
      params.issuedByUserId ?? null,
      params.notes || '',
      now,
      now
    );

  return { id: licenceId, licenceNumber, status: params.status };
}

export async function verifyBusinessLicenceServerSide(
  db: DbClient,
  businessId: string,
  expectedLicenceNumber?: string
): Promise<{
  valid: boolean;
  reason?: string;
  licence: Record<string, unknown> | null;
  subscription: Record<string, unknown> | null;
}> {
  const licence = (await db
    .prepare(`SELECT * FROM licences WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
    .get(businessId)) as Record<string, unknown> | undefined;

  if (!licence) {
    return { valid: false, reason: 'No GNV licence issued for this business.', licence: null, subscription: null };
  }

  if (expectedLicenceNumber && String(licence.licence_number) !== expectedLicenceNumber) {
    return { valid: false, reason: 'Licence number does not match business record.', licence, subscription: null };
  }

  const sub = (await db
    .prepare(`SELECT * FROM subscriptions WHERE id = ? AND business_id = ?`)
    .get(String(licence.subscription_id), businessId)) as Record<string, unknown> | undefined;

  if (!sub) {
    return { valid: false, reason: 'Associated subscription record missing.', licence, subscription: null };
  }

  const licenceParams = {
    businessId,
    subscriptionId: String(sub.id),
    licenceNumber: String(licence.licence_number),
    expiresAt: licence.expires_at ? String(licence.expires_at) : null,
    authorizedStaff: Number(licence.authorized_staff || 0),
    authorizedBranches: Number(licence.authorized_branches || 0),
  };
  const expectedDigest = computeLicenceVerificationHash(licenceParams);
  const actualDigest = String(licence.verification_hash || '');
  let digestValid = hexDigestsMatch(actualDigest, expectedDigest);
  if (!digestValid) {
    const previousSecret = getPreviousLicenceSigningSecret();
    if (previousSecret) {
      const prevDigest = computeDigestWithSecret(licenceParams, previousSecret);
      digestValid = hexDigestsMatch(actualDigest, prevDigest);
    }
  }

  if (!digestValid) {
    return { valid: false, reason: 'Licence cryptographic integrity verification failed.', licence, subscription: sub };
  }

  const allowedStatuses = new Set(['active', 'expiring_soon', 'grace_period']);
  const licStatus = String(licence.status);
  const subStatus = String(sub.status);
  if (!allowedStatuses.has(licStatus) || !allowedStatuses.has(subStatus)) {
    return {
      valid: false,
      reason: `Licence is currently ${licStatus} (subscription: ${subStatus}).`,
      licence,
      subscription: sub,
    };
  }

  return {
    valid: true,
    licence: {
      ...licence,
      features: safeJsonParse<string[]>(licence.features_json, []),
    },
    subscription: sub,
  };
}

export async function generateLicenceCertificateData(db: DbClient, businessId: string) {
  const biz = (await db
    .prepare(
      `SELECT b.id, b.name, b.category, b.currency, bp.email, bp.phone
       FROM businesses b LEFT JOIN business_profiles bp ON bp.business_id = b.id
       WHERE b.id = ?`
    )
    .get(businessId)) as Record<string, unknown> | undefined;
  if (!biz) throw new DomainError('Business not found', 404);

  const licence = (await db
    .prepare(`SELECT * FROM licences WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
    .get(businessId)) as Record<string, unknown> | undefined;
  if (!licence) throw new DomainError('No software licence has been issued for this business yet.', 404);

  const branch = (await db
    .prepare(`SELECT address, city, state, country FROM branches WHERE business_id = ? ORDER BY is_primary DESC LIMIT 1`)
    .get(businessId)) as Record<string, unknown> | undefined;

  return {
    issuer: 'GNV Worldwide • GNV Hospitality Management',
    licenceNumber: String(licence.licence_number),
    status: String(licence.status),
    businessId: String(biz.id),
    businessName: String(biz.name),
    category: String(biz.category),
    location: branch ? `${branch.address}, ${branch.city}, ${branch.state}, ${branch.country}` : '',
    planName: String(licence.plan_name),
    issuedAt: String(licence.issued_at),
    expiresAt: licence.expires_at ? String(licence.expires_at) : null,
    authorizedStaff: Number(licence.authorized_staff || 0),
    authorizedBranches: Number(licence.authorized_branches || 0),
    features: safeJsonParse<string[]>(licence.features_json, []),
    verificationDigestShort: String(licence.verification_hash || '').slice(0, 16).toUpperCase(),
  };
}

export async function listPlatformLicences(
  db: DbClient,
  filters?: { q?: string; status?: string; limit?: number; allowedBusinessIds?: string[] | null }
) {
  const where: string[] = [];
  const args: unknown[] = [];
  if (filters?.allowedBusinessIds && filters.allowedBusinessIds.length > 0) {
    const uniqueIds = Array.from(new Set(filters.allowedBusinessIds.filter(Boolean)));
    if (uniqueIds.length > 0) {
      where.push(`l.business_id IN (${uniqueIds.map(() => '?').join(', ')})`);
      args.push(...uniqueIds);
    }
  }
  if (filters?.status && filters.status !== 'all') {
    where.push(`l.status = ?`);
    args.push(filters.status);
  }
  if (filters?.q?.trim()) {
    const pat = `%${filters.q.trim().toLowerCase()}%`;
    where.push(`(LOWER(l.licence_number) LIKE ? OR LOWER(b.name) LIKE ? OR LOWER(l.plan_name) LIKE ?)`);
    args.push(pat, pat, pat);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(200, Math.max(10, Number(filters?.limit || 100)));

  const rows = (await db
    .prepare(
      `SELECT l.*, b.name AS business_name, b.slug AS business_slug, b.status AS business_status,
              s.status AS subscription_status, s.is_trial, s.billing_interval,
              rev.full_name AS revoked_by_name
       FROM licences l
       JOIN businesses b ON b.id = l.business_id
       LEFT JOIN subscriptions s ON s.id = l.subscription_id
       LEFT JOIN users rev ON rev.id = l.revoked_by_user_id
       ${whereSql}
       ORDER BY l.updated_at DESC
       LIMIT ?`
    )
    .all(...args, limit)) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    ...r,
    features: safeJsonParse<string[]>(r.features_json, []),
  }));
}

export async function performLicenceAdminAction(
  db: DbClient,
  params: {
    licenceId: string;
    action: 'validate' | 'revoke' | 'reissue_hash';
    reason?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const licence = (await db
    .prepare(`SELECT * FROM licences WHERE id = ? OR licence_number = ? LIMIT 1`)
    .get(params.licenceId, params.licenceId)) as Record<string, unknown> | undefined;
  if (!licence) throw new DomainError('Licence not found.', 404, 'LICENCE_NOT_FOUND');

  const licId = String(licence.id);
  const businessId = String(licence.business_id);
  const now = nowIso();

  if (params.action === 'validate') {
    const check = await verifyBusinessLicenceServerSide(db, businessId, String(licence.licence_number));
    await db.prepare(`UPDATE licences SET last_validated_at = ?, updated_at = ? WHERE id = ?`).run(now, now, licId);
    await recordAuditLog(db, {
      businessId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'platform_licence_validated',
      entityType: 'licence',
      entityId: licId,
      newValue: { licenceNumber: licence.licence_number, valid: check.valid, reason: check.reason || 'Signature verified' },
    });
    return { ok: true, action: 'validate', ...check };
  }

  const reason = String(params.reason || '').trim();
  if (reason.length < 5) {
    throw new DomainError('A clear justification reason (min 5 characters) is required.', 400, 'REASON_REQUIRED');
  }

  if (params.action === 'revoke') {
    await db
      .prepare(
        `UPDATE licences
         SET status = 'cancelled', revoked_at = ?, revoked_by_user_id = ?, revocation_reason = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(now, params.actorUserId, reason, now, licId);
    await recordAuditLog(db, {
      businessId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'platform_licence_revoked',
      entityType: 'licence',
      entityId: licId,
      newValue: { licenceNumber: licence.licence_number, reason },
    });
    return { ok: true, action: 'revoke', licenceId: licId, status: 'cancelled' };
  }

  const nextHash = computeLicenceVerificationHash({
    businessId,
    subscriptionId: String(licence.subscription_id),
    licenceNumber: String(licence.licence_number),
    expiresAt: licence.expires_at ? String(licence.expires_at) : null,
    authorizedStaff: Number(licence.authorized_staff || 3),
    authorizedBranches: Number(licence.authorized_branches || 1),
  });
  await db
    .prepare(
      `UPDATE licences
       SET verification_hash = ?, renewal_count = COALESCE(renewal_count, 0) + 1,
           notes = ?, last_validated_at = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(nextHash, `Signature reissued: ${reason}`, now, now, licId);

  await recordAuditLog(db, {
    businessId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'platform_licence_hash_reissued',
    entityType: 'licence',
    entityId: licId,
    newValue: { licenceNumber: licence.licence_number, reason, verificationDigestShort: nextHash.slice(0, 16).toUpperCase() },
  });
  return { ok: true, action: 'reissue_hash', licenceId: licId, verificationDigestShort: nextHash.slice(0, 16).toUpperCase() };
}
