import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import { getFolioFullDetails } from '@/lib/domain/folios';
import { handleApiError } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { id } = await context.params;
    const db = await getDb();
    const details = await getFolioFullDetails(db, session.businessId, id);
    return NextResponse.json(details);
  } catch (err) {
    return handleApiError(err);
  }
}
