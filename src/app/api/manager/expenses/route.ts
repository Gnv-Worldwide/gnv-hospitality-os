import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { SAAS_FEATURES } from '@/lib/saas/plans';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, roundMoney } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const db = await getDb();

    const expenses = await db
      .prepare(
        `SELECT e.*, b.name AS branch_name, d.name AS department_name, u.full_name AS recorded_by_name
         FROM expenses e
         JOIN branches b ON b.id = e.branch_id
         LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN users u ON u.id = e.recorded_by_user_id
         WHERE e.business_id = ? ${branchId ? 'AND e.branch_id = ?' : ''}
         ORDER BY e.expense_date DESC, e.created_at DESC LIMIT 100`
      )
      .all(...(branchId ? [session.businessId, branchId] : [session.businessId]));

    return NextResponse.json({ expenses });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.EXPENSES_RECORD);

    const body = await req.json();
    const amount = roundMoney(Number(body.amount || 0));
    const description = String(body.description || '').trim();
    const category = String(body.category || 'Operations').trim();
    await assertSubscriptionAccess(await getDb(), session.businessId, {
      feature: SAAS_FEATURES.EXPENSE_MANAGEMENT,
    });
    if (amount <= 0 || !description) {
      return NextResponse.json({ error: 'Valid expense amount and description required' }, { status: 400 });
    }

    const branchId = String(body.branchId || session.branchId || '');
    const db = await getDb();
    const id = newId('exp');

    await db
      .prepare(
        `INSERT INTO expenses (id, business_id, branch_id, department_id, category, description, amount, payment_method, expense_date, recorded_by_user_id, approved_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        session.businessId,
        branchId,
        body.departmentId || null,
        category,
        description,
        amount,
        String(body.paymentMethod || 'cash'),
        String(body.expenseDate || new Date().toISOString().slice(0, 10)),
        session.userId,
        session.userId
      );

    await recordAuditLog(db, {
      businessId: session.businessId,
      branchId,
      departmentId: body.departmentId || null,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'expense_recorded',
      entityType: 'expense',
      entityId: id,
      newValue: { category, description, amount },
    });

    return NextResponse.json({ id, amount }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
