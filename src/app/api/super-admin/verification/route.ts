import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import {
  getSpecialistScopedBusinessIds,
  PLATFORM_PERMISSIONS,
  requirePlatformPermission,
} from '@/lib/auth/platform-rbac';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { requireSession } from '@/lib/auth/session';
import {
  getBusinessVerificationDetail,
  listEnterpriseBusinesses,
  reviewBusinessVerification,
  updateBusinessProfileKyc,
  uploadBusinessVerificationDocument,
  type BusinessVerificationStatus,
} from '@/lib/domain/business-verification';
import { getClientIpForAudit } from '@/lib/utils/rate-limit';
import {
  assertFormDataTotalWithinLimit,
  assertMultipartPayloadWithinLimit,
  assertUploadedFilesWithinLimits,
  handleApiError,
  MAX_FILE_UPLOAD_BYTES,
  parseBoundedJson,
} from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { searchParams } = new URL(req.url);
    const requestedBizId = searchParams.get('businessId')?.trim() || '';

    // Business CEO or authorized tenant manager viewing own KYC/verification detail
    if (rawSession.portalType !== 'platform_admin') {
      if (!rawSession.businessId) {
        return NextResponse.json({ error: 'Business context required.' }, { status: 403 });
      }
      if (rawSession.portalType !== 'ceo' && !rawSession.permissions?.includes(PERMISSIONS.BUSINESS_SETTINGS_MANAGE)) {
        return NextResponse.json({ error: 'Forbidden: CEO or business settings authority required.' }, { status: 403 });
      }
      if (requestedBizId && requestedBizId !== rawSession.businessId) {
        return NextResponse.json({ error: 'Forbidden: cannot inspect another business verification packet.' }, { status: 403 });
      }
      const detail =
        db.dialect === 'postgres'
          ? await withTenantTransaction(rawSession.businessId, (tx) =>
              getBusinessVerificationDetail(tx, rawSession.businessId!)
            )
          : await getBusinessVerificationDetail(db, rawSession.businessId);
      return NextResponse.json({ mode: 'business_self', ...detail });
    }

    const loadPlatform = async (exec: typeof db) => {
      const { authority } = await requirePlatformPermission(
        rawSession,
        [PLATFORM_PERMISSIONS.BUSINESS_VIEW, PLATFORM_PERMISSIONS.BUSINESS_VERIFY],
        {
          db: exec,
          inPlatformTx: db.dialect === 'postgres',
          targetBusinessId: requestedBizId || undefined,
        }
      );

      if (requestedBizId) {
        const detail = await getBusinessVerificationDetail(exec, requestedBizId);
        return { mode: 'detail', ...detail };
      }

      const listed = await listEnterpriseBusinesses(exec, {
        q: searchParams.get('q') || undefined,
        category: searchParams.get('category') || undefined,
        verificationStatus: searchParams.get('verificationStatus') || undefined,
        businessStatus: searchParams.get('businessStatus') || undefined,
        includeArchived: searchParams.get('includeArchived') === 'true',
        allowedBusinessIds: getSpecialistScopedBusinessIds(authority),
        page: Number(searchParams.get('page') || 1),
        pageSize: Number(searchParams.get('pageSize') || 25),
      });

      return {
        mode: 'directory',
        businesses: listed.businesses,
        pagination: listed.pagination,
      };
    };

    const payload =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(rawSession.userId, loadPlatform)
        : await loadPlatform(db);

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const ip = getClientIpForAudit(req);
    const contentType = req.headers.get('content-type') || '';

    if (contentType.includes('multipart/form-data')) {
      assertMultipartPayloadWithinLimit(req);
      const fd = await req.formData();
      const targetBizId = String(fd.get('businessId') || rawSession.businessId || '').trim();
      const documentType = String(fd.get('documentType') || 'other').trim();
      const documentTitle = String(fd.get('documentTitle') || '').trim();
      const file = fd.get('file');
      if (!(file instanceof File) || file.size <= 0) {
        return NextResponse.json({ error: 'Valid verification document file is required.' }, { status: 400 });
      }
      assertUploadedFilesWithinLimits([{ size: file.size, name: file.name }], MAX_FILE_UPLOAD_BYTES);
      assertFormDataTotalWithinLimit(fd);
      const bytes = Buffer.from(await file.arrayBuffer());

      if (rawSession.portalType === 'platform_admin') {
        const res = await (db.dialect === 'postgres'
          ? withPlatformAdminTransaction(rawSession.userId, async (tx) => {
              const { session: admin } = await requirePlatformPermission(
                rawSession,
                PLATFORM_PERMISSIONS.BUSINESS_VERIFY,
                { db: tx, inPlatformTx: true, targetBusinessId: targetBizId }
              );
              return uploadBusinessVerificationDocument(tx, {
                businessId: targetBizId,
                documentType,
                documentTitle,
                originalFilename: file.name,
                declaredMime: file.type,
                bytes,
                uploadedByUserId: admin.userId,
                actorName: admin.fullName,
                ipAddress: ip,
              });
            })
          : (async () => {
              const { session: admin } = await requirePlatformPermission(
                rawSession,
                PLATFORM_PERMISSIONS.BUSINESS_VERIFY,
                { db, targetBusinessId: targetBizId }
              );
              return uploadBusinessVerificationDocument(db, {
                businessId: targetBizId,
                documentType,
                documentTitle,
                originalFilename: file.name,
                declaredMime: file.type,
                bytes,
                uploadedByUserId: admin.userId,
                actorName: admin.fullName,
                ipAddress: ip,
              });
            })());
        return NextResponse.json({ ok: true, document: res }, { status: 201 });
      }

      if (!rawSession.businessId || targetBizId !== rawSession.businessId) {
        return NextResponse.json({ error: 'Forbidden: cross-business verification upload denied.' }, { status: 403 });
      }
      if (rawSession.portalType !== 'ceo' && !rawSession.permissions?.includes(PERMISSIONS.BUSINESS_SETTINGS_MANAGE)) {
        return NextResponse.json({ error: 'Forbidden: CEO or settings authority required to upload KYC documents.' }, { status: 403 });
      }

      const res =
        db.dialect === 'postgres'
          ? await withTenantTransaction(rawSession.businessId, (tx) =>
              uploadBusinessVerificationDocument(tx, {
                businessId: rawSession.businessId!,
                documentType,
                documentTitle,
                originalFilename: file.name,
                declaredMime: file.type,
                bytes,
                uploadedByUserId: rawSession.userId,
                actorName: rawSession.fullName,
                ipAddress: ip,
              })
            )
          : await uploadBusinessVerificationDocument(db, {
              businessId: rawSession.businessId,
              documentType,
              documentTitle,
              originalFilename: file.name,
              declaredMime: file.type,
              bytes,
              uploadedByUserId: rawSession.userId,
              actorName: rawSession.fullName,
              ipAddress: ip,
            });
      return NextResponse.json({ ok: true, document: res }, { status: 201 });
    }

    const body = await parseBoundedJson<{
      action?: string;
      businessId?: string;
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
      submitForReview?: boolean;
      authorizedRepresentatives?: Array<{
        fullName: string;
        roleTitle: string;
        email: string;
        phone: string;
        isPrimary?: boolean;
      }>;
    }>(req, 64 * 1024);

    const targetBizId = String(body.businessId || rawSession.businessId || '').trim();
    if (!targetBizId) {
      return NextResponse.json({ error: 'businessId is required.' }, { status: 400 });
    }

    if (rawSession.portalType === 'platform_admin') {
      const runAdminUpdate = async (exec: typeof db) => {
        const { session: admin } = await requirePlatformPermission(
          rawSession,
          PLATFORM_PERMISSIONS.BUSINESS_VERIFY,
          { db: exec, inPlatformTx: db.dialect === 'postgres', targetBusinessId: targetBizId }
        );
        return updateBusinessProfileKyc(exec, {
          ...body,
          businessId: targetBizId,
          actorUserId: admin.userId,
          actorName: admin.fullName,
          ipAddress: ip,
        });
      };
      const out =
        db.dialect === 'postgres'
          ? await withPlatformAdminTransaction(rawSession.userId, runAdminUpdate)
          : await runAdminUpdate(db);
      return NextResponse.json(out);
    }

    if (!rawSession.businessId || targetBizId !== rawSession.businessId) {
      return NextResponse.json({ error: 'Forbidden: cross-business KYC update denied.' }, { status: 403 });
    }
    if (rawSession.portalType !== 'ceo' && !rawSession.permissions?.includes(PERMISSIONS.BUSINESS_SETTINGS_MANAGE)) {
      return NextResponse.json({ error: 'Forbidden: CEO or settings authority required.' }, { status: 403 });
    }

    const out =
      db.dialect === 'postgres'
        ? await withTenantTransaction(rawSession.businessId, (tx) =>
            updateBusinessProfileKyc(tx, {
              ...body,
              businessId: rawSession.businessId!,
              actorUserId: rawSession.userId,
              actorName: rawSession.fullName,
              ipAddress: ip,
            })
          )
        : await updateBusinessProfileKyc(db, {
            ...body,
            businessId: rawSession.businessId,
            actorUserId: rawSession.userId,
            actorName: rawSession.fullName,
            ipAddress: ip,
          });
    return NextResponse.json(out);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const ip = getClientIpForAudit(req);
    const body = await parseBoundedJson<{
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
    }>(req, 64 * 1024);

    if (!body.businessId) {
      return NextResponse.json({ error: 'businessId is required.' }, { status: 400 });
    }

    const runReview = async (exec: typeof db) => {
      const { session: admin } = await requirePlatformPermission(
        rawSession,
        PLATFORM_PERMISSIONS.BUSINESS_VERIFY,
        { db: exec, inPlatformTx: db.dialect === 'postgres', targetBusinessId: body.businessId }
      );
      return reviewBusinessVerification(exec, {
        businessId: body.businessId,
        verificationStatus: body.verificationStatus,
        isMarketplacePublished: body.isMarketplacePublished,
        reason: body.reason,
        notes: body.notes,
        checklist: body.checklist,
        documentReviews: body.documentReviews,
        reviewerUserId: admin.userId,
        reviewerName: admin.fullName,
        ipAddress: ip,
      });
    };

    const result =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(rawSession.userId, runReview)
        : await runReview(db);

    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
