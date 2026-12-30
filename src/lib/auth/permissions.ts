export const PERMISSIONS = {
  POS_ORDERS_VIEW: 'pos.orders.view',
  POS_ORDERS_MANAGE: 'pos.orders.manage',
  POS_PAYMENTS_COLLECT: 'pos.payments.collect',
  POS_DISCOUNT_APPLY: 'pos.discount.apply',
  POS_REFUND_ISSUE: 'pos.refund.issue',

  ROOMS_VIEW: 'rooms.view',
  ROOMS_MANAGE: 'rooms.manage',
  RESERVATIONS_MANAGE: 'reservations.manage',
  CHECKIN_CHECKOUT: 'reservations.checkin_checkout',

  INVENTORY_VIEW: 'inventory.view',
  INVENTORY_RECEIVE: 'inventory.receive',
  INVENTORY_ADJUST: 'inventory.adjust',
  INVENTORY_TRANSFER: 'inventory.transfer',
  INVENTORY_WASTAGE: 'inventory.wastage',
  INVENTORY_APPROVE: 'inventory.approve',
  PRODUCTS_CREATE: 'products.create',
  PRODUCTS_MANAGE_PRICES: 'products.manage_prices',
  TABLES_MANAGE: 'tables.manage',

  SHIFT_OPEN_CLOSE: 'shift.open_close',
  SHIFT_REOPEN_OVERRIDE: 'shift.reopen_override',

  REPORTS_DEPARTMENT: 'reports.department',
  REPORTS_EXECUTIVE: 'reports.executive',
  EXPENSES_RECORD: 'expenses.record',
  ACCOUNTING_MANAGE: 'accounting.manage',

  STAFF_MANAGE: 'staff.manage',
  CREATE_EMPLOYEE: 'staff.create',
  INVITE_EMPLOYEE: 'staff.invite',
  EDIT_EMPLOYEE: 'staff.edit',
  ASSIGN_EMPLOYEE_BRANCH: 'staff.assign_branch',
  ASSIGN_EMPLOYEE_DEPARTMENT: 'staff.assign_department',
  SUSPEND_EMPLOYEE: 'staff.suspend',
  REACTIVATE_EMPLOYEE: 'staff.reactivate',
  ARCHIVE_EMPLOYEE: 'staff.archive',
  DEPARTMENTS_MANAGE: 'departments.manage',
  BRANCHES_MANAGE: 'branches.manage',
  LOSS_PREVENTION_MANAGE: 'loss_prevention.manage',
  BUSINESS_SETTINGS_MANAGE: 'business.settings.manage',

  CUSTOMERS_VIEW: 'customers.view',
  CUSTOMERS_MANAGE: 'customers.manage',
  GUEST_ID_VIEW: 'customers.id.view',
  GUEST_ID_MANAGE: 'customers.id.manage',
  BILLING_ADD_CHARGE: 'billing.add_charge',
  ACCOUNTANT_PORTAL: 'accountant.portal',
  DELIVERY_MANAGE: 'delivery.manage',
  RIDER_OPERATIONS: 'rider.operations',
  HR_MANAGE: 'hr.manage',
  PAYROLL_MANAGE: 'payroll.manage',
  HOUSEKEEPING_MANAGE: 'housekeeping.manage',
  PROCUREMENT_MANAGE: 'procurement.manage',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export type StaffRole =
  | 'ceo'
  | 'manager'
  | 'branch_manager'
  | 'delivery_manager'
  | 'supervisor'
  | 'receptionist'
  | 'kitchen'
  | 'bar'
  | 'waiter'
  | 'cashier'
  | 'housekeeping'
  | 'storekeeper'
  | 'inventory_officer'
  | 'accountant'
  | 'security'
  | 'rider';

export interface RecruitmentPermissionControl {
  key:
    | 'CREATE_EMPLOYEE'
    | 'INVITE_EMPLOYEE'
    | 'EDIT_EMPLOYEE'
    | 'ASSIGN_EMPLOYEE_BRANCH'
    | 'ASSIGN_EMPLOYEE_DEPARTMENT'
    | 'SUSPEND_EMPLOYEE'
    | 'REACTIVATE_EMPLOYEE'
    | 'ARCHIVE_EMPLOYEE';
  permission: Permission;
  label: string;
  description: string;
}

export const RECRUITMENT_PERMISSION_CONTROLS: RecruitmentPermissionControl[] = [
  {
    key: 'CREATE_EMPLOYEE',
    permission: PERMISSIONS.CREATE_EMPLOYEE,
    label: 'Create Employee Account',
    description: 'Allow creating individual logins with temporary passwords inside authorized branches.',
  },
  {
    key: 'INVITE_EMPLOYEE',
    permission: PERMISSIONS.INVITE_EMPLOYEE,
    label: 'Invite Employee by Email',
    description: 'Allow sending, resending, and revoking email onboarding invitations.',
  },
  {
    key: 'EDIT_EMPLOYEE',
    permission: PERMISSIONS.EDIT_EMPLOYEE,
    label: 'Edit Employee Details',
    description: 'Allow updating subordinate roles, names, phones, and permitted permissions.',
  },
  {
    key: 'ASSIGN_EMPLOYEE_BRANCH',
    permission: PERMISSIONS.ASSIGN_EMPLOYEE_BRANCH,
    label: 'Assign / Transfer Branch',
    description: 'Allow selecting or transferring employees within authorized branches.',
  },
  {
    key: 'ASSIGN_EMPLOYEE_DEPARTMENT',
    permission: PERMISSIONS.ASSIGN_EMPLOYEE_DEPARTMENT,
    label: 'Assign Department',
    description: 'Allow assigning or changing employee department within the selected branch.',
  },
  {
    key: 'SUSPEND_EMPLOYEE',
    permission: PERMISSIONS.SUSPEND_EMPLOYEE,
    label: 'Suspend Employee',
    description: 'Allow suspending active subordinate accounts and revoking their sessions.',
  },
  {
    key: 'REACTIVATE_EMPLOYEE',
    permission: PERMISSIONS.REACTIVATE_EMPLOYEE,
    label: 'Reactivate Employee',
    description: 'Allow reactivating suspended subordinate accounts within seat limits.',
  },
  {
    key: 'ARCHIVE_EMPLOYEE',
    permission: PERMISSIONS.ARCHIVE_EMPLOYEE,
    label: 'Archive Employee',
    description: 'Allow archiving former employees while preserving immutable audit history.',
  },
];

export const ALL_PERMISSIONS: Permission[] = Object.values(PERMISSIONS);

export const VALID_PERMISSIONS_SET = new Set<string>(ALL_PERMISSIONS);

export const VALID_STAFF_ROLES: StaffRole[] = [
  'ceo',
  'manager',
  'branch_manager',
  'delivery_manager',
  'supervisor',
  'receptionist',
  'kitchen',
  'bar',
  'waiter',
  'cashier',
  'housekeeping',
  'storekeeper',
  'inventory_officer',
  'accountant',
  'security',
  'rider',
];

export const VALID_STAFF_ROLES_SET = new Set<string>(VALID_STAFF_ROLES);

const STAFF_ROLE_RANK: Record<StaffRole, number> = {
  ceo: 100,
  manager: 80,
  branch_manager: 60,
  delivery_manager: 50,
  supervisor: 20,
  accountant: 15,
  inventory_officer: 15,
  receptionist: 10,
  kitchen: 10,
  bar: 10,
  waiter: 10,
  cashier: 10,
  housekeeping: 10,
  storekeeper: 10,
  security: 10,
  rider: 10,
};

export const ROLE_DEFAULT_PERMISSIONS: Record<StaffRole, Permission[]> = {
  ceo: ALL_PERMISSIONS,
  manager: ALL_PERMISSIONS.filter((p) => p !== PERMISSIONS.BUSINESS_SETTINGS_MANAGE),
  branch_manager: [
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.POS_ORDERS_MANAGE,
    PERMISSIONS.POS_PAYMENTS_COLLECT,
    PERMISSIONS.POS_DISCOUNT_APPLY,
    PERMISSIONS.POS_REFUND_ISSUE,
    PERMISSIONS.ROOMS_VIEW,
    PERMISSIONS.ROOMS_MANAGE,
    PERMISSIONS.RESERVATIONS_MANAGE,
    PERMISSIONS.CHECKIN_CHECKOUT,
    PERMISSIONS.INVENTORY_VIEW,
    PERMISSIONS.INVENTORY_RECEIVE,
    PERMISSIONS.INVENTORY_ADJUST,
    PERMISSIONS.INVENTORY_TRANSFER,
    PERMISSIONS.INVENTORY_WASTAGE,
    PERMISSIONS.INVENTORY_APPROVE,
    PERMISSIONS.PRODUCTS_CREATE,
    PERMISSIONS.TABLES_MANAGE,
    PERMISSIONS.SHIFT_OPEN_CLOSE,
    PERMISSIONS.REPORTS_DEPARTMENT,
    PERMISSIONS.REPORTS_EXECUTIVE,
    PERMISSIONS.EXPENSES_RECORD,
    PERMISSIONS.STAFF_MANAGE,
    PERMISSIONS.CREATE_EMPLOYEE,
    PERMISSIONS.INVITE_EMPLOYEE,
    PERMISSIONS.EDIT_EMPLOYEE,
    PERMISSIONS.ASSIGN_EMPLOYEE_BRANCH,
    PERMISSIONS.ASSIGN_EMPLOYEE_DEPARTMENT,
    PERMISSIONS.SUSPEND_EMPLOYEE,
    PERMISSIONS.REACTIVATE_EMPLOYEE,
    PERMISSIONS.LOSS_PREVENTION_MANAGE,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.CUSTOMERS_MANAGE,
    PERMISSIONS.GUEST_ID_VIEW,
    PERMISSIONS.GUEST_ID_MANAGE,
    PERMISSIONS.BILLING_ADD_CHARGE,
    PERMISSIONS.DELIVERY_MANAGE,
    PERMISSIONS.HR_MANAGE,
    PERMISSIONS.HOUSEKEEPING_MANAGE,
    PERMISSIONS.PROCUREMENT_MANAGE,
  ],
  delivery_manager: [
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.POS_ORDERS_MANAGE,
    PERMISSIONS.DELIVERY_MANAGE,
    PERMISSIONS.REPORTS_DEPARTMENT,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.EXPENSES_RECORD,
  ],
  supervisor: [
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.POS_ORDERS_MANAGE,
    PERMISSIONS.POS_PAYMENTS_COLLECT,
    PERMISSIONS.POS_DISCOUNT_APPLY,
    PERMISSIONS.INVENTORY_VIEW,
    PERMISSIONS.INVENTORY_WASTAGE,
    PERMISSIONS.TABLES_MANAGE,
    PERMISSIONS.SHIFT_OPEN_CLOSE,
    PERMISSIONS.REPORTS_DEPARTMENT,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.CUSTOMERS_MANAGE,
    PERMISSIONS.GUEST_ID_VIEW,
    PERMISSIONS.BILLING_ADD_CHARGE,
  ],
  receptionist: [
    PERMISSIONS.ROOMS_VIEW,
    PERMISSIONS.RESERVATIONS_MANAGE,
    PERMISSIONS.CHECKIN_CHECKOUT,
    PERMISSIONS.POS_PAYMENTS_COLLECT,
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.SHIFT_OPEN_CLOSE,
    PERMISSIONS.REPORTS_DEPARTMENT,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.CUSTOMERS_MANAGE,
    PERMISSIONS.GUEST_ID_VIEW,
    PERMISSIONS.GUEST_ID_MANAGE,
    PERMISSIONS.BILLING_ADD_CHARGE,
    PERMISSIONS.HOUSEKEEPING_MANAGE,
  ],
  kitchen: [
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.POS_ORDERS_MANAGE,
    PERMISSIONS.INVENTORY_VIEW,
    PERMISSIONS.INVENTORY_WASTAGE,
    PERMISSIONS.SHIFT_OPEN_CLOSE,
    PERMISSIONS.REPORTS_DEPARTMENT,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.BILLING_ADD_CHARGE,
  ],
  bar: [
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.POS_ORDERS_MANAGE,
    PERMISSIONS.POS_PAYMENTS_COLLECT,
    PERMISSIONS.INVENTORY_VIEW,
    PERMISSIONS.INVENTORY_WASTAGE,
    PERMISSIONS.SHIFT_OPEN_CLOSE,
    PERMISSIONS.REPORTS_DEPARTMENT,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.CUSTOMERS_MANAGE,
    PERMISSIONS.BILLING_ADD_CHARGE,
  ],
  waiter: [
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.POS_ORDERS_MANAGE,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.CUSTOMERS_MANAGE,
    PERMISSIONS.BILLING_ADD_CHARGE,
  ],
  cashier: [
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.POS_ORDERS_MANAGE,
    PERMISSIONS.POS_PAYMENTS_COLLECT,
    PERMISSIONS.SHIFT_OPEN_CLOSE,
    PERMISSIONS.REPORTS_DEPARTMENT,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.CUSTOMERS_MANAGE,
    PERMISSIONS.BILLING_ADD_CHARGE,
  ],
  housekeeping: [
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.POS_ORDERS_MANAGE,
    PERMISSIONS.ROOMS_VIEW,
    PERMISSIONS.HOUSEKEEPING_MANAGE,
    PERMISSIONS.INVENTORY_VIEW,
    PERMISSIONS.INVENTORY_WASTAGE,
    PERMISSIONS.SHIFT_OPEN_CLOSE,
    PERMISSIONS.REPORTS_DEPARTMENT,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.BILLING_ADD_CHARGE,
  ],
  storekeeper: [
    PERMISSIONS.INVENTORY_VIEW,
    PERMISSIONS.INVENTORY_RECEIVE,
    PERMISSIONS.INVENTORY_TRANSFER,
    PERMISSIONS.INVENTORY_WASTAGE,
    PERMISSIONS.REPORTS_DEPARTMENT,
  ],
  inventory_officer: [
    PERMISSIONS.INVENTORY_VIEW,
    PERMISSIONS.INVENTORY_RECEIVE,
    PERMISSIONS.INVENTORY_ADJUST,
    PERMISSIONS.INVENTORY_TRANSFER,
    PERMISSIONS.INVENTORY_WASTAGE,
    PERMISSIONS.INVENTORY_APPROVE,
    PERMISSIONS.PRODUCTS_CREATE,
    PERMISSIONS.REPORTS_DEPARTMENT,
    PERMISSIONS.PROCUREMENT_MANAGE,
  ],
  accountant: [
    PERMISSIONS.ACCOUNTANT_PORTAL,
    PERMISSIONS.ACCOUNTING_MANAGE,
    PERMISSIONS.POS_PAYMENTS_COLLECT,
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.ROOMS_VIEW,
    PERMISSIONS.REPORTS_DEPARTMENT,
    PERMISSIONS.REPORTS_EXECUTIVE,
    PERMISSIONS.EXPENSES_RECORD,
    PERMISSIONS.PAYROLL_MANAGE,
    PERMISSIONS.PROCUREMENT_MANAGE,
    PERMISSIONS.INVENTORY_VIEW,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.CUSTOMERS_MANAGE,
  ],
  security: [
    PERMISSIONS.POS_ORDERS_VIEW,
    PERMISSIONS.ROOMS_VIEW,
    PERMISSIONS.SHIFT_OPEN_CLOSE,
    PERMISSIONS.REPORTS_DEPARTMENT,
  ],
  rider: [
    PERMISSIONS.RIDER_OPERATIONS,
  ],
};

export function isManagementRole(role: string | null | undefined): boolean {
  return role === 'ceo' || role === 'manager' || role === 'branch_manager' || role === 'delivery_manager';
}

/**
 * Checks whether a value is one of the allowed tenant staff/management roles.
 */
export function isValidStaffRole(role: unknown): role is StaffRole {
  return typeof role === 'string' && VALID_STAFF_ROLES_SET.has(role);
}

/**
 * Checks whether a value is a recognized permission constant.
 */
export function isValidPermission(permission: unknown): permission is Permission {
  return typeof permission === 'string' && VALID_PERMISSIONS_SET.has(permission);
}

/**
 * Returns true only when the authenticated user holds true tenant CEO authority
 * (both user portal type and employee role must be 'ceo').
 */
export function isCeoAuthority(caller: { portalType?: string | null; role?: string | null }): boolean {
  return caller.portalType === 'ceo' && caller.role === 'ceo';
}

/**
 * Returns true when the management user is authorized to view/manage across all branches
 * of their business (CEO or general business manager).
 */
export function isCompanyWideManagementRole(caller: {
  portalType?: string | null;
  role?: string | null;
}): boolean {
  return isCeoAuthority(caller) || caller.role === 'manager';
}

/**
 * Returns true when the caller holds company-wide executive or central accounting
 * authority (CEO, general manager, or central accountant with explicit portal &
 * accounting management permissions).
 */
export function isCentralAccountingAuthority(caller: {
  portalType?: string | null;
  role?: string | null;
  permissions?: string[];
}): boolean {
  if (isCeoAuthority(caller)) return true;
  const perms = Array.isArray(caller.permissions) ? caller.permissions : [];
  if (caller.role !== 'manager' && caller.role !== 'accountant') return false;
  return perms.includes(PERMISSIONS.ACCOUNTANT_PORTAL) && perms.includes(PERMISSIONS.ACCOUNTING_MANAGE);
}

/**
 * Returns the numeric privilege tier of a validated StaffRole.
 */
export function getStaffRoleRank(role: StaffRole): number {
  return STAFF_ROLE_RANK[role];
}

/**
 * Validates an explicit array of requested permission strings against the canonical allowlist.
 * Returns deduplicated Permission[] on success or throws a list of unknown permissions.
 */
export function normalizeAndValidatePermissions(input: unknown[]): {
  valid: Permission[];
  invalid: string[];
} {
  const valid: Permission[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  for (const item of input) {
    const raw = typeof item === 'string' ? item.trim() : String(item ?? '');
    if (!isValidPermission(raw)) {
      invalid.push(raw);
      continue;
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      valid.push(raw);
    }
  }

  return { valid, invalid };
}

export interface PermissionOverrides {
  grants: Permission[];
  revokes: Permission[];
}

export function parsePermissionOverrides(raw: unknown): PermissionOverrides {
  const empty: PermissionOverrides = { grants: [], revokes: [] };
  if (!raw) return empty;
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return empty;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return empty;
  const rec = obj as { grants?: unknown; revokes?: unknown };
  const grants = Array.isArray(rec.grants)
    ? normalizeAndValidatePermissions(rec.grants).valid
    : [];
  const revokes = Array.isArray(rec.revokes)
    ? normalizeAndValidatePermissions(rec.revokes).valid
    : [];
  return { grants, revokes };
}

export function applyPermissionOverrides(
  basePermissions: string[],
  overrides: PermissionOverrides
): Permission[] {
  const set = new Set<string>(basePermissions.filter((p) => isValidPermission(p)));
  for (const g of overrides.grants) {
    set.add(g);
  }
  for (const r of overrides.revokes) {
    set.delete(r);
  }
  return Array.from(set) as Permission[];
}
