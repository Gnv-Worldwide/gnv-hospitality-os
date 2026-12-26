import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import { assertSameBusinessOrAlert, requireSession } from '@/lib/auth/session';
import { recordSystemAuthAuditLogRpc } from '@/lib/auth/pg-auth-rpc';
import { recordAuditLog } from '@/lib/domain/audit';
import {
  isValidSafeFilename,
  readEncryptedPrivateFileBytes,
  readPublicOrMigratedAssetBytes,
  verifyPrivateFileSignedParams,
} from '@/lib/storage/media';
import { handleApiError } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ filename: string }> }
) {
  try {
    const { filename } = await context.params;

    // Strictly block path traversal and non-whitelist filenames before touching disk or storage
    if (!isValidSafeFilename(filename)) {
      return NextResponse.json({ error: 'Invalid filename' }, { status: 400 });
    }

    const { searchParams } = new URL(req.url);
    const isPrivate = searchParams.get('private') === '1';

    if (isPrivate) {
      const session = await requireSession(req);
      const bizParam = String(searchParams.get('biz') || '').trim();
      const expParam = Number(searchParams.get('exp') || '0');
      const sigParam = String(searchParams.get('sig') || '').trim();

      if (!bizParam || !expParam || !sigParam) {
        return NextResponse.json({ error: 'Signed private file parameters missing' }, { status: 400 });
      }
      await assertSameBusinessOrAlert(session, bizParam, 'access private uploaded document');

      const sigValid = verifyPrivateFileSignedParams({
        filename,
        businessId: bizParam,
        userId: session.userId,
        expUnix: expParam,
        sig: sigParam,
      });
      if (!sigValid) {
        return NextResponse.json({ error: 'Private file link is invalid or expired' }, { status: 403 });
      }

      const fileObj = await readEncryptedPrivateFileBytes(bizParam, filename);
      if (!fileObj) {
        return NextResponse.json({ error: 'Private file not found' }, { status: 404 });
      }

      const auditPayload = {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'private_file_downloaded',
        entityType: 'media_upload',
        entityId: filename,
      };
      if (session.businessId) {
        await withTenantTransaction(session.businessId, (tx) => recordAuditLog(tx, auditPayload));
      } else if (session.portalType === 'platform_admin') {
        await withPlatformAdminTransaction(session.userId, (tx) => recordAuditLog(tx, auditPayload));
      } else {
        const db = await getDb();
        await recordSystemAuthAuditLogRpc(db, {
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'private_file_downloaded',
          entityType: 'media_upload',
          entityId: filename,
        });
      }

      return new NextResponse(new Uint8Array(fileObj.bytes), {
        status: 200,
        headers: {
          'Content-Type': fileObj.mimeType,
          'Content-Disposition': `inline; filename="${filename}"`,
          'Cache-Control': 'no-store, private',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      });
    }

    const asset = await readPublicOrMigratedAssetBytes(filename);
    if (!asset) {
      return NextResponse.json({ error: 'File not found' }, { status: 404 });
    }

    return new NextResponse(new Uint8Array(asset.bytes), {
      status: 200,
      headers: {
        'Content-Type': asset.mimeType,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
