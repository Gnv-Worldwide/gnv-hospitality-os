import type { DbClient } from '@/lib/db/client';
import { newId } from '@/lib/db/client';
import { notifyManagement } from './audit';

export type AlertRiskLevel = 'low' | 'medium' | 'high' | 'critical';

export async function createLossPreventionAlert(
  db: DbClient,
  params: {
    businessId: string;
    branchId?: string | null;
    departmentId?: string | null;
    employeeUserId?: string | null;
    alertType: string;
    riskLevel: AlertRiskLevel;
    transactionRef?: string;
    expectedValue?: number;
    actualValue?: number;
    difference?: number;
    explanation: string;
  }
): Promise<string> {
  const id = newId('lpa');
  await db
    .prepare(
      `INSERT INTO loss_prevention_alerts
       (id, business_id, branch_id, department_id, employee_user_id, alert_type, risk_level, transaction_ref, expected_value, actual_value, difference, explanation)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.businessId,
      params.branchId ?? null,
      params.departmentId ?? null,
      params.employeeUserId ?? null,
      params.alertType,
      params.riskLevel,
      params.transactionRef ?? '',
      params.expectedValue ?? 0,
      params.actualValue ?? 0,
      params.difference ?? 0,
      params.explanation
    );

  await notifyManagement(db, params.businessId, {
    category: 'loss_prevention',
    title: `[${params.riskLevel.toUpperCase()}] Loss Prevention Review`,
    message: params.explanation,
    linkUrl: '/manager?tab=loss-prevention',
  });

  return id;
}

export async function evaluateRepeatedDamageAlert(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId: string;
    employeeUserId: string;
    employeeName: string;
  }
): Promise<void> {
  const row = (await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM stock_movements
       WHERE business_id = ? AND performed_by_user_id = ?
         AND movement_type IN ('damaged', 'wastage')
         AND created_at >= datetime('now', '-1 day')`
    )
    .get(params.businessId, params.employeeUserId)) as { cnt: number };

  if (row && row.cnt >= 3) {
    await createLossPreventionAlert(db, {
      businessId: params.businessId,
      branchId: params.branchId,
      departmentId: params.departmentId,
      employeeUserId: params.employeeUserId,
      alertType: 'repeated_damaged_goods',
      riskLevel: row.cnt >= 5 ? 'high' : 'medium',
      expectedValue: 0,
      actualValue: row.cnt,
      difference: row.cnt,
      explanation: `Review recommended: ${params.employeeName} recorded ${row.cnt} damaged or wastage stock entries within the last 24 hours.`,
    });
  }
}

export async function evaluateRefundFrequencyAlert(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId?: string | null;
    employeeUserId: string;
    employeeName: string;
    transactionRef: string;
    refundAmount: number;
  }
): Promise<void> {
  const row = (await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM payments
       WHERE business_id = ? AND recorded_by_user_id = ?
         AND payment_type = 'refund'
         AND created_at >= datetime('now', '-1 day')`
    )
    .get(params.businessId, params.employeeUserId)) as { cnt: number };

  if (row && row.cnt >= 3) {
    await createLossPreventionAlert(db, {
      businessId: params.businessId,
      branchId: params.branchId,
      departmentId: params.departmentId ?? null,
      employeeUserId: params.employeeUserId,
      alertType: 'unusual_refund_frequency',
      riskLevel: 'high',
      transactionRef: params.transactionRef,
      expectedValue: 0,
      actualValue: params.refundAmount,
      difference: params.refundAmount,
      explanation: `Review recommended: ${params.employeeName} processed ${row.cnt} refund transactions in the last 24 hours (latest ref: ${params.transactionRef}).`,
    });
  }
}

export async function evaluateRecurringShortageAlert(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId: string;
    departmentName: string;
  }
): Promise<void> {
  const row = (await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM loss_prevention_alerts
       WHERE business_id = ? AND department_id = ?
         AND alert_type = 'stock_variance'
         AND created_at >= datetime('now', '-7 days')`
    )
    .get(params.businessId, params.departmentId)) as { cnt: number };

  if (row && row.cnt >= 3) {
    await createLossPreventionAlert(db, {
      businessId: params.businessId,
      branchId: params.branchId,
      departmentId: params.departmentId,
      alertType: 'recurring_department_shortage',
      riskLevel: 'critical',
      expectedValue: 0,
      actualValue: row.cnt,
      difference: row.cnt,
      explanation: `Pattern detected for management review: ${params.departmentName} has recorded ${row.cnt} stock shortage variances over the past 7 days.`,
    });
  }
}
