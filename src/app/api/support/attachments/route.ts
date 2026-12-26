import { NextRequest, NextResponse } from 'next/server';
import { resolvePlatformAuthority } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { attachFileToTicket, runWithSessionTicketScope } from '@/lib/domain/support';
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
    const session = await requireSession(req);
    const rl = await checkRequestRateLimit(req, `support-attach:${session.userId}`, 25, 10 * 60_000, 'ip');
    if (!rl.allowed) {
      return NextResponse.json({ error: 'Too many file uploads. Please wait.' }, { status: 429 });
    }

    assertMultipartPayloadWithinLimit(req);
    const formData = await req.formData();
    const ticketId = String(formData.get('ticketId') || '').trim();
    const messageId = String(formData.get('messageId') || '').trim() || null;
    const visibility = String(formData.get('visibility') || 'ticket_parties').trim() === 'internal_only'
      ? 'internal_only'
      : 'ticket_parties';
    const file = formData.get('file');

    if (!ticketId) {
      return NextResponse.json({ error: 'ticketId is required' }, { status: 400 });
    }
    if (!(file instanceof File) || file.size <= 0) {
      return NextResponse.json({ error: 'Valid non-empty attachment file is required' }, { status: 400 });
    }
    assertUploadedFilesWithinLimits([{ size: file.size, name: file.name }], MAX_FILE_UPLOAD_BYTES);
    assertFormDataTotalWithinLimit(formData);

    const bytes = Buffer.from(await file.arrayBuffer());
    const result = await runWithSessionTicketScope(session, async (tx) => {
      const platformAuthority =
        session.portalType === 'platform_admin'
          ? await resolvePlatformAuthority(tx, session.userId, { inPlatformTx: true })
          : null;
      return attachFileToTicket(
        tx,
        { session, platformAuthority },
        {
          ticketId,
          fileName: file.name || 'attachment',
          mimeType: file.type || '',
          bytes,
          visibility,
          messageId,
        }
      );
    });

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
