import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { requireSession } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { readVerificationDocumentBytes } from '@/lib/storage/media';
import { getClientIpForAudit } from '@/lib/utils/rate-limit';
import { handleApiError } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const { id } = await context.params;
    const db = await getDb();
    const ip = getClientIpForAudit(req);

    const resolveDoc = async (exec: typeof db) => {
      const doc = (await exec
        .prepare(
          `SELECT id, business_id, document_type, document_title, original_filename, mime_type, storage_key
           FROM business_verification_documents WHERE id = ?`
        )
        .get(id)) as
        | {
            id: string;
            business_id: string;
            document_type: string;
            document_title: string;
            original_filename: string;
            mime_type: string;
            storage_key: string;
          }
        | undefined;
      if (!doc) return null;

      if (rawSession.portalType === 'platform_admin') {
        await requirePlatformPermission(
          rawSession,
          PLATFORM_PERMISSIONS.BUSINESS_VERIFY,
          { db: exec, targetBusinessId: doc.business_id }
        );
      } else {
        if (!rawSession.businessId || rawSession.businessId !== doc.business_id) {
          throw new Error('FORBIDDEN_CROSS_TENANT_DOC');
        }
        if (rawSession.portalType !== 'ceo' && !rawSession.permissions?.includes(PERMISSIONS.BUSINESS_SETTINGS_MANAGE)) {
          throw new Error('FORBIDDEN_ROLE_DOC');
        }
      }

      await recordAuditLog(exec, {
        businessId: doc.business_id,
        actorUserId: rawSession.userId,
        actorName: rawSession.fullName,
        action: 'verification_document_downloaded',
        entityType: 'business_verification_document',
        entityId: doc.id,
        ipAddress: ip,
        newValue: { documentType: doc.document_type, filename: doc.original_filename },
      });

      return doc;
    };

    let doc: Awaited<ReturnType<typeof resolveDoc>>;
    try {
      if (rawSession.portalType === 'platform_admin') {
        doc =
          db.dialect === 'postgres'
            ? await withPlatformAdminTransaction(rawSession.userId, resolveDoc)
            : await resolveDoc(db);
      } else if (rawSession.businessId) {
        doc =
          db.dialect === 'postgres'
            ? await withTenantTransaction(rawSession.businessId, resolveDoc)
            : await resolveDoc(db);
      } else {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
    } catch (e) {
      if (e instanceof Error && (e.message === 'FORBIDDEN_CROSS_TENANT_DOC' || e.message === 'FORBIDDEN_ROLE_DOC')) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
      throw e;
    }

    if (!doc) {
      return NextResponse.json({ error: 'Verification document not found.' }, { status: 404 });
    }

    const file = await readVerificationDocumentBytes(doc.business_id, doc.storage_key);
    if (!file) {
      return NextResponse.json({ error: 'Verification document file not found in storage.' }, { status: 404 });
    }

    const safeDownloadName = doc.original_filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    return new NextResponse(new Uint8Array(file.bytes), {
      status: 200,
      headers: {
        'Content-Type': file.mimeType,
        'Content-Disposition': `inline; filename="${safeDownloadName}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store, private',
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
