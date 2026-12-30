import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import {
  assertNotCeoOperationalWrite,
  getCurrentSession,
  requirePermission,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { storeValidatedUpload } from '@/lib/storage/media';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import {
  assertFormDataTotalWithinLimit,
  assertMultipartPayloadWithinLimit,
  assertUploadedFilesWithinLimits,
  handleApiError,
  MAX_FILE_UPLOAD_BYTES,
} from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    if (!(await checkRequestRateLimit(req, 'upload', 30, 60_000)).allowed) {
      return NextResponse.json({ error: 'Too many uploads. Please wait a minute.' }, { status: 429 });
    }

    const session = await getCurrentSession(req);
    if (session?.mustChangePassword) {
      return NextResponse.json(
        { error: 'Password change required before accessing this resource', code: 'PASSWORD_CHANGE_REQUIRED' },
        { status: 403 }
      );
    }
    assertMultipartPayloadWithinLimit(req);
    const formData = await req.formData();
    const file = formData.get('file');
    const purpose = String(formData.get('purpose') || 'brand_asset').trim();
    const isRoomImagePurpose = purpose === 'room_image';
    const requestedPrivate =
      String(formData.get('visibility') || '') === 'private' ||
      purpose === 'transfer_proof' ||
      purpose === 'private_document' ||
      purpose === 'damage_evidence' ||
      purpose === 'guest_id';

    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'No image file provided' }, { status: 400 });
    }

    assertUploadedFilesWithinLimits([{ size: file.size, name: file.name }], MAX_FILE_UPLOAD_BYTES);
    assertFormDataTotalWithinLimit(formData);

    if (isRoomImagePurpose) {
      if (!session || !session.businessId) {
        return NextResponse.json(
          { error: 'Authenticated tenant session is required for room image uploads.' },
          { status: 401 }
        );
      }
      assertNotCeoOperationalWrite(session, 'upload room images');
      requirePermission(session, PERMISSIONS.ROOMS_MANAGE);
    }

    if (purpose === 'damage_evidence' && session && session.businessId) {
      assertNotCeoOperationalWrite(session, 'submit damaged goods reports');
      requirePermission(session, PERMISSIONS.INVENTORY_WASTAGE);
    }

    if (requestedPrivate && (!session || !session.businessId)) {
      return NextResponse.json(
        { error: 'Authenticated tenant session is required for private document uploads.' },
        { status: 401 }
      );
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    const stored = await storeValidatedUpload({
      bytes,
      declaredMime: file.type,
      businessId: session?.businessId || null,
      visibility: requestedPrivate ? 'private' : 'public',
      privateKind: requestedPrivate ? (purpose === 'guest_id' ? 'guest_id' : 'private_doc') : undefined,
      assetPrefix: isRoomImagePurpose ? 'rooms' : undefined,
      userId: session?.userId || null,
    });

    if (session?.userId) {
      try {
        const writeAudit = async (exec: Awaited<ReturnType<typeof getDb>>) => {
          await recordAuditLog(exec, {
            businessId: session.businessId,
            branchId: session.branchId,
            actorUserId: session.userId,
            actorName: session.fullName,
            action: requestedPrivate ? 'private_file_uploaded' : 'public_asset_uploaded',
            entityType: 'media_upload',
            entityId: stored.filename,
            newValue: {
              purpose,
              provider: stored.provider,
              mimeType: stored.mimeType,
              visibility: stored.visibility,
            },
          });
        };
        if (session.businessId) {
          await withTenantTransaction(session.businessId, writeAudit);
        } else if (session.portalType === 'platform_admin') {
          await withPlatformAdminTransaction(session.userId, writeAudit);
        } else {
          const db = await getDb();
          await writeAudit(db);
        }
      } catch {
        // Non-blocking audit write during early pre-tenant onboarding
      }
    }

    return NextResponse.json(
      {
        url: stored.url,
        filename: stored.filename,
        mimeType: stored.mimeType,
        provider: stored.provider,
        visibility: stored.visibility,
        signedUrl: stored.signedUrl,
        signedExpiresAt: stored.signedExpiresAt,
      },
      { status: 201 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
