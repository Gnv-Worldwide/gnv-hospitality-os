import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertSameBusinessOrAlert,
  hasPermission,
  requireCeoSession,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { isValidSafeMaintenanceFilename, readMaintenanceAttachmentBytes } from '@/lib/storage/media';
import { handleApiError } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ attachmentId: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { attachmentId } = await context.params;

    const authorizedMeta = await withTenantTransaction(session.businessId, async (tx) => {
      if (session.portalType === 'ceo' && session.role === 'ceo') {
        await requireCeoSession(rawSession, tx);
      } else if (
        !hasPermission(session, PERMISSIONS.HOUSEKEEPING_MANAGE) &&
        !hasPermission(session, PERMISSIONS.ROOMS_MANAGE) &&
        !hasPermission(session, PERMISSIONS.PROCUREMENT_MANAGE) &&
        !hasPermission(session, PERMISSIONS.EXPENSES_RECORD) &&
        !hasPermission(session, PERMISSIONS.REPORTS_EXECUTIVE)
      ) {
        return { denied: true as const };
      }

      const att = (await tx
        .prepare(`SELECT * FROM maintenance_attachments WHERE id = ? LIMIT 1`)
        .get(attachmentId)) as Record<string, unknown> | undefined;
      if (!att) {
        return { missing: true as const };
      }

      await assertSameBusinessOrAlert(session, String(att.business_id), 'download maintenance attachment');
      if (!(session.portalType === 'ceo' && session.role === 'ceo')) {
        await assertBranchAccessOrAlert(session, String(att.branch_id), 'download maintenance attachment', { tx });
      }

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: String(att.branch_id),
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'maintenance_attachment_viewed',
        entityType: 'maintenance_attachment',
        entityId: attachmentId,
      });

      return { att };
    });

    if ('denied' in authorizedMeta && authorizedMeta.denied) {
      return NextResponse.json({ error: 'Maintenance attachment access permission required.' }, { status: 403 });
    }
    if ('missing' in authorizedMeta || !authorizedMeta.att) {
      return NextResponse.json({ error: 'Maintenance attachment not found.' }, { status: 404 });
    }

    const att = authorizedMeta.att;
    const safeFileKey = String(att.url_or_key || '').trim();
    if (!isValidSafeMaintenanceFilename(safeFileKey)) {
      return NextResponse.json({ error: 'Stored attachment reference is invalid.' }, { status: 404 });
    }

    const fileObj = await readMaintenanceAttachmentBytes(String(att.business_id), safeFileKey);
    if (!fileObj) {
      return NextResponse.json({ error: 'Attachment binary unavailable in storage.' }, { status: 404 });
    }

    const safeDownloadName = String(att.file_name || safeFileKey).replace(/[^a-zA-Z0-9._-]/g, '_');

    const isMediaInline =
      fileObj.mimeType.startsWith('image/') ||
      fileObj.mimeType.startsWith('video/') ||
      fileObj.mimeType === 'application/pdf';

    return new NextResponse(new Uint8Array(fileObj.bytes), {
      status: 200,
      headers: {
        'Content-Type': fileObj.mimeType,
        'Content-Disposition': `${isMediaInline ? 'inline' : 'attachment'}; filename="${safeDownloadName}"`,
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; media-src 'self'; sandbox",
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
