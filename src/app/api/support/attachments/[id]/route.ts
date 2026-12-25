import { NextRequest, NextResponse } from 'next/server';
import { resolvePlatformAuthority } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { authorizeAndReadSupportAttachment, runWithSessionTicketScope } from '@/lib/domain/support';
import { handleApiError } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await requireSession(req);
    const { id } = await context.params;
    const attachmentId = String(id || '').trim();
    if (!attachmentId) {
      return NextResponse.json({ error: 'Attachment ID is required' }, { status: 400 });
    }

    const fileResult = await runWithSessionTicketScope(session, async (tx) => {
      const platformAuthority =
        session.portalType === 'platform_admin'
          ? await resolvePlatformAuthority(tx, session.userId, { inPlatformTx: true })
          : null;
      return authorizeAndReadSupportAttachment(tx, { session, platformAuthority }, attachmentId);
    });

    const safeDisplayName = fileResult.fileName.replace(/["\\\r\n;]+/g, '_');
    return new NextResponse(new Uint8Array(fileResult.bytes), {
      status: 200,
      headers: {
        'Content-Type': fileResult.mimeType,
        'Content-Disposition': `inline; filename="${safeDisplayName}"`,
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
