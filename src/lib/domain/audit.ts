import type { DbClient } from '@/lib/db/client';
import { newId } from '@/lib/db/client';

export async function recordAuditLog(
  db: DbClient,
  params: {
    businessId?: string | null;
    branchId?: string | null;
    departmentId?: string | null;
    actorUserId?: string | null;
    actorName: string;
    action: string;
    entityType: string;
    entityId: string;
    previousValue?: unknown;
    newValue?: unknown;
    deviceInfo?: string;
    ipAddress?: string;
  }
): Promise<string> {
  const id = newId('aud');
  await db
    .prepare(
      `INSERT INTO audit_logs
       (id, business_id, branch_id, department_id, actor_user_id, actor_name, action, entity_type, entity_id, previous_value_json, new_value_json, device_info, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.businessId ?? null,
      params.branchId ?? null,
      params.departmentId ?? null,
      params.actorUserId ?? null,
      params.actorName,
      params.action,
      params.entityType,
      params.entityId,
      params.previousValue !== undefined ? JSON.stringify(params.previousValue) : null,
      params.newValue !== undefined ? JSON.stringify(params.newValue) : null,
      params.deviceInfo ?? '',
      params.ipAddress ?? ''
    );
  return id;
}

export async function createNotification(
  db: DbClient,
  params: {
    businessId?: string | null;
    recipientUserId: string;
    recipientRole?: string;
    category: string;
    title: string;
    message: string;
    linkUrl?: string;
  }
): Promise<string> {
  const id = newId('ntf');
  await db
    .prepare(
      `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message, link_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.businessId ?? null,
      params.recipientUserId,
      params.recipientRole ?? '',
      params.category,
      params.title,
      params.message,
      params.linkUrl ?? ''
    );
  return id;
}

export async function notifyManagement(
  db: DbClient,
  businessId: string,
  params: {
    category: string;
    title: string;
    message: string;
    linkUrl?: string;
    includeInventoryOfficers?: boolean;
  }
): Promise<void> {
  const roles = params.includeInventoryOfficers
    ? `('ceo', 'manager', 'branch_manager', 'inventory_officer')`
    : `('ceo', 'manager', 'branch_manager')`;

  const managers = (await db
    .prepare(
      `SELECT user_id, role FROM employees
       WHERE business_id = ? AND status = 'active' AND role IN ${roles}`
    )
    .all(businessId)) as Array<{ user_id: string; role: string }>;

  for (const mgr of managers) {
    await createNotification(db, {
      businessId,
      recipientUserId: mgr.user_id,
      recipientRole: mgr.role,
      category: params.category,
      title: params.title,
      message: params.message,
      linkUrl: params.linkUrl ?? '/manager',
    });
  }
}

export async function notifyDepartmentStaff(
  db: DbClient,
  businessId: string,
  departmentId: string,
  params: {
    category: string;
    title: string;
    message: string;
    linkUrl?: string;
  }
): Promise<void> {
  const staff = (await db
    .prepare(
      `SELECT user_id, role FROM employees
       WHERE business_id = ? AND department_id = ? AND status = 'active'`
    )
    .all(businessId, departmentId)) as Array<{ user_id: string; role: string }>;

  for (const member of staff) {
    await createNotification(db, {
      businessId,
      recipientUserId: member.user_id,
      recipientRole: member.role,
      category: params.category,
      title: params.title,
      message: params.message,
      linkUrl: params.linkUrl ?? '/staff',
    });
  }
}
