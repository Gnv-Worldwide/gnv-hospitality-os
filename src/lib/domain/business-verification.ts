import { createHash } from 'node:crypto';
import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { recordAuditLog } from '@/lib/domain/audit';
import { storeValidatedVerificationDocument } from '@/lib/storage/media';
import { DomainError, safeJsonParse } from '@/lib/utils/format';

export const BUSINESS_VERIFICATION_STATUSES = [
  'unverified',
  'pending',
  'submitted',
  'under_review',
  'additional_info_required',
  'verified',
  'rejected',
] as const;

export type BusinessVerificationStatus = (typeof BUSINESS_VERIFICATION_STATUSES)[number];

export const VERIFICATION_DOC_TYPES = [
  'cac_certificate',
  'tin_certificate',
  'director_id',
  'address_proof',
  'operating_licence',
  'other',
] as const;

export type VerificationDocType = (typeof VERIFICATION_DOC_TYPES)[number];

export interface AuthorizedRepresentativeInput {
  fullName: string;
  roleTitle: string;
  email: string;
  phone: string;
  isPrimary?: boolean;
}

export async function listEnterpriseBusinesses(
  db: DbClient,
  filters?: {
    q?: string;
    category?: string;
    verificationStatus?: string;
    businessStatus?: string;
    includeArchived?: boolean;
    allowedBusinessIds?: string[] | null;
    page?: number;
    pageSize?: number;
  }
) {
  const where: string[] = [];
  const args: unknown[] = [];

  if (filters?.allowedBusinessIds && filters.allowedBusinessIds.length > 0) {
    const uniqueIds = Array.from(new Set(filters.allowedBusinessIds.filter(Boolean)));
    if (uniqueIds.length > 0) {
      where.push(`b.id IN (${uniqueIds.map(() => '?').join(', ')})`);
      args.push(...uniqueIds);
    }
  }

  if (!filters?.includeArchived) {
    where.push(`COALESCE(b.status, 'active') != 'archived'`);
  }
  if (filters?.q && filters.q.trim()) {
    const pattern = `%${filters.q.trim().toLowerCase()}%`;
    where.push(
      `(LOWER(b.name) LIKE ? OR LOWER(b.slug) LIKE ? OR LOWER(COALESCE(bp.trading_name, '')) LIKE ? OR LOWER(COALESCE(bp.registration_number, '')) LIKE ? OR LOWER(COALESCE(bp.email, '')) LIKE ?)`
    );
    args.push(pattern, pattern, pattern, pattern, pattern);
  }
  if (filters?.category && filters.category.trim() && filters.category !== 'all') {
    where.push(`LOWER(b.category) = LOWER(?)`);
    args.push(filters.category.trim());
  }
  if (filters?.verificationStatus && filters.verificationStatus !== 'all') {
    where.push(`COALESCE(b.verification_status, 'unverified') = ?`);
    args.push(filters.verificationStatus.trim());
  }
  if (filters?.businessStatus && filters.businessStatus !== 'all') {
    where.push(`COALESCE(b.status, 'active') = ?`);
    args.push(filters.businessStatus.trim());
  }

  const pageSize = Math.min(100, Math.max(10, Number(filters?.pageSize || 25)));
  const page = Math.max(1, Number(filters?.page || 1));
  const offset = (page - 1) * pageSize;
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const totalRow = (await db
    .prepare(`SELECT COUNT(*) AS cnt FROM businesses b LEFT JOIN business_profiles bp ON bp.business_id = b.id ${whereSql}`)
    .get(...args)) as { cnt?: number } | undefined;

  const rows = (await db
    .prepare(
      `SELECT b.id, b.slug, b.name, b.category, b.currency, b.timezone,
              b.status, b.verification_status, b.is_marketplace_published,
              b.verification_submitted_at, b.verification_reviewed_at,
              b.admin_status_locked, b.created_at, b.updated_at,
              bp.registered_name, bp.trading_name, bp.registration_number, bp.tax_id,
              bp.email AS contact_email, bp.phone AS contact_phone,
              s.plan_code, s.plan_name, s.status AS subscription_status, s.is_trial, s.expires_at,
              (SELECT COUNT(*) FROM branches br WHERE br.business_id = b.id AND COALESCE(br.status, 'active') != 'archived') AS active_branch_count,
              (SELECT COUNT(*) FROM branches br WHERE br.business_id = b.id) AS total_branch_count,
              (SELECT COUNT(*) FROM business_verification_documents d WHERE d.business_id = b.id) AS document_count,
              (SELECT COUNT(*) FROM business_verification_documents d WHERE d.business_id = b.id AND d.status = 'submitted') AS pending_document_count,
              COALESCE(ra.risk_level, 'normal') AS risk_level
       FROM businesses b
       LEFT JOIN business_profiles bp ON bp.business_id = b.id
       LEFT JOIN subscriptions s ON s.id = (SELECT s2.id FROM subscriptions s2 WHERE s2.business_id = b.id ORDER BY s2.created_at DESC LIMIT 1)
       LEFT JOIN business_risk_assessments ra ON ra.business_id = b.id
       ${whereSql}
       ORDER BY
         CASE COALESCE(b.verification_status, 'unverified')
           WHEN 'submitted' THEN 0
           WHEN 'under_review' THEN 1
           WHEN 'additional_info_required' THEN 2
           WHEN 'pending' THEN 3
           ELSE 4
         END,
         b.created_at DESC
       LIMIT ? OFFSET ?`
    )
    .all(...args, pageSize, offset)) as Array<Record<string, unknown>>;

  return {
    businesses: rows,
    pagination: {
      page,
      pageSize,
      total: Number(totalRow?.cnt ?? rows.length),
      totalPages: Math.max(1, Math.ceil(Number(totalRow?.cnt ?? rows.length) / pageSize)),
    },
  };
}

export async function getBusinessVerificationDetail(db: DbClient, businessId: string) {
  const business = (await db
    .prepare(
      `SELECT b.*, bp.logo_url, bp.description, bp.phone AS contact_phone, bp.email AS contact_email,
              bp.website, bp.operating_hours, bp.tax_id, bp.registered_name, bp.trading_name,
              bp.registration_number, bp.authorized_representatives_json, bp.services_json,
              owner.full_name AS owner_name, owner.email AS owner_email, owner.phone AS owner_phone,
              rev.full_name AS verification_reviewer_name
       FROM businesses b
       LEFT JOIN business_profiles bp ON bp.business_id = b.id
       LEFT JOIN users owner ON owner.id = b.owner_user_id
       LEFT JOIN users rev ON rev.id = b.verification_reviewed_by
       WHERE b.id = ?`
    )
    .get(businessId)) as Record<string, unknown> | undefined;

  if (!business) throw new DomainError('Business not found.', 404, 'BUSINESS_NOT_FOUND');

  const [branches, documents, history, subscription, licence, riskAssessment, restrictions, complianceCases, onboardingSteps] =
    await Promise.all([
      db
        .prepare(
          `SELECT br.id, br.name, br.code, br.address, br.city, br.state, br.country, br.phone, br.email,
                  br.status, br.is_primary, br.is_active, br.closed_reason, br.manager_user_id,
                  mgr.full_name AS manager_name, mgr.email AS manager_email,
                  (SELECT COUNT(*) FROM employees e WHERE e.branch_id = br.id AND e.status = 'active') AS staff_count,
                  (SELECT COUNT(*) FROM departments dp WHERE dp.branch_id = br.id AND COALESCE(dp.status, 'active') = 'active') AS department_count,
                  (SELECT COUNT(*) FROM orders o WHERE o.branch_id = br.id) AS orders_count,
                  (SELECT COUNT(*) FROM reservations res WHERE res.branch_id = br.id) AS reservations_count
           FROM branches br
           LEFT JOIN users mgr ON mgr.id = br.manager_user_id
           WHERE br.business_id = ?
           ORDER BY br.is_primary DESC, br.created_at ASC`
        )
        .all(businessId),
      db
        .prepare(
          `SELECT d.*, up.full_name AS uploaded_by_name, rv.full_name AS reviewer_name
           FROM business_verification_documents d
           LEFT JOIN users up ON up.id = d.uploaded_by_user_id
           LEFT JOIN users rv ON rv.id = d.reviewer_user_id
           WHERE d.business_id = ?
           ORDER BY d.created_at DESC`
        )
        .all(businessId),
      db
        .prepare(
          `SELECT * FROM business_verification_history
           WHERE business_id = ?
           ORDER BY created_at DESC LIMIT 60`
        )
        .all(businessId),
      db
        .prepare(`SELECT * FROM subscriptions WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
        .get(businessId),
      db
        .prepare(`SELECT * FROM licences WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
        .get(businessId),
      db
        .prepare(`SELECT * FROM business_risk_assessments WHERE business_id = ?`)
        .get(businessId),
      db
        .prepare(`SELECT * FROM business_restrictions WHERE business_id = ?`)
        .get(businessId),
      db
        .prepare(
          `SELECT id, case_ref, flag_category, risk_level, status, summary, review_due_date, created_at
           FROM business_compliance_cases WHERE business_id = ? ORDER BY created_at DESC LIMIT 20`
        )
        .all(businessId),
      db
        .prepare(`SELECT step_key, title, is_completed, completed_at FROM business_onboarding_steps WHERE business_id = ? ORDER BY step_key ASC`)
        .all(businessId),
    ]);

  return {
    business: {
      ...business,
      authorizedRepresentatives: safeJsonParse<AuthorizedRepresentativeInput[]>(business.authorized_representatives_json, []),
      verificationChecklist: safeJsonParse<Record<string, boolean>>(business.verification_checklist_json, {}),
      services: safeJsonParse<string[]>(business.services_json, []),
    },
    branches,
    documents,
    history: (history as Array<Record<string, unknown>>).map((h) => ({
      ...h,
      checklist: safeJsonParse<Record<string, unknown>>(h.checklist_json, {}),
    })),
    subscription: subscription || null,
    licence: licence || null,
    riskAssessment: riskAssessment || null,
    restrictions: restrictions || null,
    complianceCases,
    onboardingSteps,
  };
}

export async function updateBusinessProfileKyc(
  db: DbClient,
  params: {
    businessId: string;
    registeredName?: string;
    tradingName?: string;
    registrationNumber?: string;
    taxId?: string;
    phone?: string;
    email?: string;
    website?: string;
    address?: string;
    country?: string;
    timezone?: string;
    authorizedRepresentatives?: AuthorizedRepresentativeInput[];
    submitForReview?: boolean;
    actorUserId: string;
    actorName: string;
    ipAddress?: string;
  }
) {
  const biz = (await db
    .prepare(`SELECT id, verification_status, status, timezone FROM businesses WHERE id = ?`)
    .get(params.businessId)) as { id: string; verification_status: string; status: string; timezone: string } | undefined;
  if (!biz) throw new DomainError('Business not found.', 404);
  if (biz.status === 'archived') {
    throw new DomainError('Archived business records are locked and cannot be modified.', 403, 'BUSINESS_ARCHIVED');
  }

  const profile = (await db
    .prepare(`SELECT * FROM business_profiles WHERE business_id = ?`)
    .get(params.businessId)) as Record<string, unknown> | undefined;
  const now = nowIso();

  const regName = params.registeredName !== undefined ? String(params.registeredName).trim() : String(profile?.registered_name || '');
  const tradeName = params.tradingName !== undefined ? String(params.tradingName).trim() : String(profile?.trading_name || '');
  const regNo = params.registrationNumber !== undefined ? String(params.registrationNumber).trim() : String(profile?.registration_number || '');
  const taxId = params.taxId !== undefined ? String(params.taxId).trim() : String(profile?.tax_id || '');
  const phone = params.phone !== undefined ? String(params.phone).trim() : String(profile?.phone || '');
  const email = params.email !== undefined ? String(params.email).trim() : String(profile?.email || '');
  const website = params.website !== undefined ? String(params.website).trim() : String(profile?.website || '');
  const reps = params.authorizedRepresentatives
    ? JSON.stringify(
        params.authorizedRepresentatives
          .filter((r) => r.fullName?.trim() && r.email?.trim())
          .slice(0, 10)
          .map((r) => ({
            fullName: String(r.fullName).trim(),
            roleTitle: String(r.roleTitle || 'Authorized Representative').trim(),
            email: String(r.email).trim(),
            phone: String(r.phone || '').trim(),
            isPrimary: Boolean(r.isPrimary),
          }))
      )
    : String(profile?.authorized_representatives_json || '[]');

  await db
    .prepare(
      `UPDATE business_profiles
       SET registered_name = ?, trading_name = ?, registration_number = ?, tax_id = ?,
           phone = ?, email = ?, website = ?, authorized_representatives_json = ?
       WHERE business_id = ?`
    )
    .run(regName, tradeName, regNo, taxId, phone, email, website, reps, params.businessId);

  if (params.timezone?.trim()) {
    await db
      .prepare(`UPDATE businesses SET timezone = ?, updated_at = ? WHERE id = ?`)
      .run(params.timezone.trim(), now, params.businessId);
  }

  if (params.address?.trim() || params.country?.trim()) {
    const primary = (await db
      .prepare(`SELECT id, address, country FROM branches WHERE business_id = ? AND is_primary = 1 LIMIT 1`)
      .get(params.businessId)) as { id: string; address: string; country: string } | undefined;
    if (primary) {
      await db
        .prepare(`UPDATE branches SET address = ?, country = ?, updated_at = ? WHERE id = ?`)
        .run(
          params.address?.trim() || primary.address,
          params.country?.trim() || primary.country,
          now,
          primary.id
        );
    }
  }

  let nextVerifStatus = biz.verification_status;
  if (params.submitForReview && ['unverified', 'pending', 'additional_info_required', 'rejected'].includes(biz.verification_status)) {
    nextVerifStatus = 'submitted';
    await db
      .prepare(
        `UPDATE businesses
         SET verification_status = 'submitted', verification_submitted_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(now, now, params.businessId);
  }

  await db
    .prepare(
      `INSERT INTO business_verification_history
       (id, business_id, previous_status, new_status, action, notes, reason, checklist_json, actor_user_id, actor_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', '{}', ?, ?, ?)`
    )
    .run(
      newId('bvh'),
      params.businessId,
      biz.verification_status,
      nextVerifStatus,
      params.submitForReview ? 'profile_kyc_submitted' : 'profile_kyc_updated',
      params.submitForReview ? 'Business profile KYC updated and submitted for verification review.' : 'Business KYC profile details updated.',
      params.actorUserId,
      params.actorName,
      now
    );

  await recordAuditLog(db, {
    businessId: params.businessId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: params.submitForReview ? 'business_kyc_submitted' : 'business_kyc_profile_updated',
    entityType: 'business',
    entityId: params.businessId,
    ipAddress: params.ipAddress,
    newValue: { registrationNumber: regNo, taxId, verificationStatus: nextVerifStatus },
  });

  return { ok: true, verificationStatus: nextVerifStatus };
}

export async function uploadBusinessVerificationDocument(
  db: DbClient,
  params: {
    businessId: string;
    documentType: string;
    documentTitle: string;
    originalFilename: string;
    declaredMime?: string;
    bytes: Buffer;
    uploadedByUserId: string;
    actorName: string;
    ipAddress?: string;
  }
) {
  const biz = (await db
    .prepare(`SELECT id, status, verification_status FROM businesses WHERE id = ?`)
    .get(params.businessId)) as { id: string; status: string; verification_status: string } | undefined;
  if (!biz) throw new DomainError('Business not found.', 404);
  if (biz.status === 'archived') {
    throw new DomainError('Archived businesses cannot receive new verification documents.', 403, 'BUSINESS_ARCHIVED');
  }

  const docType = VERIFICATION_DOC_TYPES.includes(params.documentType as VerificationDocType)
    ? (params.documentType as VerificationDocType)
    : 'other';

  const stored = await storeValidatedVerificationDocument({
    bytes: params.bytes,
    declaredMime: params.declaredMime,
    businessId: params.businessId,
    userId: params.uploadedByUserId,
  });

  const sha256Digest = createHash('sha256').update(params.bytes).digest('hex');
  const id = newId('bdoc');
  const now = nowIso();
  const safeTitle = (params.documentTitle || docType.replace(/_/g, ' ')).trim().slice(0, 140);

  await db
    .prepare(
      `INSERT INTO business_verification_documents
       (id, business_id, document_type, document_title, original_filename, mime_type, file_size_bytes,
        storage_provider, storage_key, sha256_digest, status, uploaded_by_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?)`
    )
    .run(
      id,
      params.businessId,
      docType,
      safeTitle,
      params.originalFilename.slice(0, 180) || stored.filename,
      stored.mimeType,
      stored.sizeBytes,
      stored.provider,
      stored.storagePath,
      sha256Digest,
      params.uploadedByUserId,
      now
    );

  let nextVerifStatus = biz.verification_status;
  if (['unverified', 'pending', 'additional_info_required', 'rejected'].includes(biz.verification_status)) {
    nextVerifStatus = 'submitted';
    await db
      .prepare(
        `UPDATE businesses
         SET verification_status = 'submitted', verification_submitted_at = COALESCE(verification_submitted_at, ?), updated_at = ?
         WHERE id = ?`
      )
      .run(now, now, params.businessId);
  }

  await db
    .prepare(
      `INSERT INTO business_verification_history
       (id, business_id, previous_status, new_status, action, notes, reason, checklist_json, actor_user_id, actor_name, created_at)
       VALUES (?, ?, ?, ?, 'document_uploaded', ?, '', '{}', ?, ?, ?)`
    )
    .run(
      newId('bvh'),
      params.businessId,
      biz.verification_status,
      nextVerifStatus,
      `Uploaded verification document (${docType}): ${safeTitle}`,
      params.uploadedByUserId,
      params.actorName,
      now
    );

  await recordAuditLog(db, {
    businessId: params.businessId,
    actorUserId: params.uploadedByUserId,
    actorName: params.actorName,
    action: 'business_verification_document_uploaded',
    entityType: 'business_verification_document',
    entityId: id,
    ipAddress: params.ipAddress,
    newValue: { docType, title: safeTitle, sha256Digest, mimeType: stored.mimeType, sizeBytes: stored.sizeBytes },
  });

  return {
    id,
    documentType: docType,
    documentTitle: safeTitle,
    mimeType: stored.mimeType,
    sizeBytes: stored.sizeBytes,
    sha256Digest,
    status: 'submitted',
    verificationStatus: nextVerifStatus,
  };
}

export async function reviewBusinessVerification(
  db: DbClient,
  params: {
    businessId: string;
    verificationStatus: BusinessVerificationStatus;
    isMarketplacePublished?: boolean;
    reason?: string;
    notes?: string;
    checklist?: Record<string, boolean>;
    documentReviews?: Array<{
      documentId: string;
      status: 'under_review' | 'approved' | 'rejected' | 'info_requested';
      reviewerNotes?: string;
    }>;
    reviewerUserId: string;
    reviewerName: string;
    ipAddress?: string;
  }
) {
  if (!BUSINESS_VERIFICATION_STATUSES.includes(params.verificationStatus)) {
    throw new DomainError('Invalid verification status decision.', 400, 'INVALID_VERIFICATION_STATUS');
  }

  const biz = (await db
    .prepare(`SELECT id, name, status, verification_status, is_marketplace_published, owner_user_id FROM businesses WHERE id = ?`)
    .get(params.businessId)) as
    | {
        id: string;
        name: string;
        status: string;
        verification_status: string;
        is_marketplace_published: number;
        owner_user_id: string | null;
      }
    | undefined;
  if (!biz) throw new DomainError('Business not found.', 404);

  const reason = String(params.reason || '').trim();
  const notes = String(params.notes || '').trim();
  if (['rejected', 'additional_info_required'].includes(params.verificationStatus) && reason.length < 5) {
    throw new DomainError('A clear reason (min 5 characters) is required when rejecting or requesting additional information.', 400, 'REASON_REQUIRED');
  }

  const now = nowIso();
  // Suspended, restricted, deactivated, or archived businesses can never be marketplace published nor reactivated via verification
  const lifecycleAllowsPublish = biz.status === 'active';
  const nextPublished =
    params.verificationStatus === 'verified'
      ? lifecycleAllowsPublish
        ? params.isMarketplacePublished !== undefined
          ? params.isMarketplacePublished
            ? 1
            : 0
          : 1
        : 0
      : 0;

  await db
    .prepare(
      `UPDATE businesses
       SET verification_status = ?,
           is_marketplace_published = ?,
           verification_reviewed_at = ?,
           verification_reviewed_by = ?,
           verification_rejection_reason = ?,
           verification_notes = ?,
           verification_checklist_json = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .run(
      params.verificationStatus,
      nextPublished,
      now,
      params.reviewerUserId,
      params.verificationStatus === 'verified' ? '' : reason,
      notes,
      JSON.stringify(params.checklist || {}),
      now,
      params.businessId
    );

  if (Array.isArray(params.documentReviews) && params.documentReviews.length > 0) {
    for (const dr of params.documentReviews) {
      if (!dr.documentId) continue;
      if (!['under_review', 'approved', 'rejected', 'info_requested'].includes(dr.status)) continue;
      await db
        .prepare(
          `UPDATE business_verification_documents
           SET status = ?, reviewer_user_id = ?, reviewer_notes = ?, reviewed_at = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(
          dr.status,
          params.reviewerUserId,
          String(dr.reviewerNotes || '').trim(),
          now,
          dr.documentId,
          params.businessId
        );
    }
  }

  await db
    .prepare(
      `INSERT INTO business_verification_history
       (id, business_id, previous_status, new_status, action, notes, reason, checklist_json, actor_user_id, actor_name, created_at)
       VALUES (?, ?, ?, ?, 'verification_reviewed', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      newId('bvh'),
      params.businessId,
      biz.verification_status,
      params.verificationStatus,
      notes,
      reason,
      JSON.stringify(params.checklist || {}),
      params.reviewerUserId,
      params.reviewerName,
      now
    );

  if (biz.owner_user_id) {
    const title =
      params.verificationStatus === 'verified'
        ? 'Business Verification Approved'
        : params.verificationStatus === 'additional_info_required'
          ? 'Additional Verification Information Required'
          : params.verificationStatus === 'rejected'
            ? 'Business Verification Not Approved'
            : 'Business Verification Status Updated';
    await db
      .prepare(
        `INSERT INTO notifications
         (id, business_id, recipient_user_id, recipient_role, category, title, message, link_url, is_read, created_at)
         VALUES (?, ?, ?, 'ceo', 'verification', ?, ?, '/ceo?tab=verification', 0, ?)`
      )
      .run(
        newId('ntf'),
        params.businessId,
        biz.owner_user_id,
        title,
        reason || notes || `Verification status changed from ${biz.verification_status} to ${params.verificationStatus}.`,
        now
      );
  }

  await recordAuditLog(db, {
    businessId: params.businessId,
    actorUserId: params.reviewerUserId,
    actorName: params.reviewerName,
    action: 'business_verification_reviewed',
    entityType: 'business',
    entityId: params.businessId,
    ipAddress: params.ipAddress,
    previousValue: { verificationStatus: biz.verification_status, isMarketplacePublished: Boolean(biz.is_marketplace_published) },
    newValue: {
      verificationStatus: params.verificationStatus,
      isMarketplacePublished: Boolean(nextPublished),
      reason,
      notes,
    },
  });

  return {
    ok: true,
    businessId: params.businessId,
    verificationStatus: params.verificationStatus,
    isMarketplacePublished: Boolean(nextPublished),
  };
}
