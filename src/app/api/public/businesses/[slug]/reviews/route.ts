import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTenantTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const session = await requireSession(req);
    if (!session.customerId) {
      return NextResponse.json({ error: 'Customer account required to post a review' }, { status: 403 });
    }
    const { slug } = await context.params;
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const rating = Math.min(5, Math.max(1, Math.round(Number(body.rating || 5))));
    const comment = String(body.comment || '').trim();

    const db = await getDb();
    const biz = (await db.prepare(`SELECT id FROM businesses WHERE slug = ? AND status = 'active'`).get(slug)) as
      | { id: string }
      | undefined;
    if (!biz) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }

    await withTenantTransaction(biz.id, async (tx) => {
      await tx
        .prepare(`INSERT INTO customer_reviews (id, business_id, customer_id, rating, comment) VALUES (?, ?, ?, ?, ?)`)
        .run(newId('rev'), biz.id, session.customerId, rating, comment);

      const agg = (await tx
        .prepare(`SELECT AVG(rating) AS avg_rating, COUNT(*) AS cnt FROM customer_reviews WHERE business_id = ?`)
        .get(biz.id)) as { avg_rating: number; cnt: number };

      await tx
        .prepare(`UPDATE business_profiles SET rating_avg = ?, review_count = ? WHERE business_id = ?`)
        .run(Number((agg.avg_rating || rating).toFixed(2)), agg.cnt, biz.id);
    });

    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
