import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireRiderSession, requireSession } from '@/lib/auth/session';
import { reportDeliveryIssue } from '@/lib/domain/delivery';
import { handleApiError } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const raw = await requireSession(req);
    const session = requireRiderSession(raw);
    const { id } = await context.params;
    const body = await req.json();
    const db = await getDb();

    // Ensure rider owns this delivery
    const deliv = (await db
      .prepare(`SELECT rider_id FROM deliveries WHERE id = ?`)
      .get(id)) as { rider_id: string | null } | undefined;
    if (!deliv) {
      return NextResponse.json({ error: 'Delivery not found' }, { status: 404 });
    }
    if (deliv.rider_id !== session.riderId) {
      return NextResponse.json({ error: 'Forbidden: delivery not assigned to this rider' }, { status: 403 });
    }

    const result = await reportDeliveryIssue(db, {
      deliveryId: id,
      reportedByUserId: session.userId,
      reportedByRole: 'rider',
      issueType: String(body.issueType || 'other'),
      severity: body.severity || 'medium',
      description: String(body.description || ''),
    });

    return NextResponse.json({ ok: true, ...result }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
