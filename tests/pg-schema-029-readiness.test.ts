import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `hos-schema-029-readiness-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import {
  closeDbForTest,
  evaluatePgReadiness,
  inspectPgRuntimeRole,
  verifyProductionSchema020To029,
  type PgQueryable,
} from '@/lib/db/client';

interface SimulatedCatalog {
  tables: Map<string, { rlsEnabled: boolean; forceRls: boolean }>;
  columns: Set<string>;
  functions: Map<string, { isSecDef: boolean; hosAppPoolExec: boolean; rlsRoleExec: boolean }>;
  policies: Set<string>;
  roles: Map<
    string,
    {
      isSuperuser: boolean;
      hasBypassRls: boolean;
      inheritEnabled: boolean;
      canLogin: boolean;
      hasRlsMember: boolean;
      hasRlsAmbientUsage: boolean;
      hasRlsSet: boolean;
      ownsPublicTables: boolean;
    }
  >;
}

const VALID_STRICT_EXPR =
  "(business_id = NULLIF(current_setting('app.current_business_id'::text, true), ''::text))";

const ALL_TABLES = [
  'businesses',
  'branches',
  'departments',
  'products',
  'rooms',
  'room_categories',
  'customers',
  'orders',
  'deliveries',
  'riders',
  'notifications',
  'licences',
  'subscription_invoices',
  'subscription_payments',
  'payment_webhook_events',
  'reservations',
  'customer_folios',
  'folio_charges',
  'payments',
  'department_orders',
  'order_items',
  'order_eta_history',
  'guest_registrations',
  'virtual_payment_accounts',
  'customer_notification_logs',
  'rider_assignments',
  'rider_cash_ledger',
  'delivery_issues',
  'delivery_location_updates',
  'bank_transfer_submissions',
  'business_payment_methods',
  'employee_invitations',
  'ownership_transfers',
  'security_logs',
  'maintenance_requests',
  'maintenance_attachments',
  'maintenance_expenses',
  'maintenance_events',
  'platform_roles',
  'platform_staff_profiles',
  'platform_mfa_credentials',
  'platform_staff_invitations',
  'platform_staff_team_transfers',
  'business_restrictions',
  'support_ticket_escalations',
  'support_ticket_internal_notes',
  'support_ticket_attachments',
  'business_risk_assessments',
  'business_compliance_cases',
  'support_access_grants',
  'business_deletion_requests',
  'support_ticket_events',
  'support_sla_policies',
  'business_verification_documents',
  'business_verification_history',
  'subscription_refund_requests',
  'gnv_reconciliation_records',
  'platform_health_snapshots',
  'platform_incidents',
  'platform_incident_events',
  'platform_alerts',
  'audit_logs',
  'subscriptions',
  'users',
  'sessions',
  'email_otp_codes',
  'support_tickets',
  'support_ticket_messages',
  'business_email_contacts',
  'subscription_notifications',
  'email_delivery_logs',
  'business_profiles',
  'product_categories',
  'customer_reviews',
  'employees',
  'shifts',
  'tables',
  'payment_provider_configs',
  'business_bank_accounts',
  'payroll_runs',
  'payroll_items',
  'password_reset_tokens',
  'platform_settings',
  'email_campaigns',
  'email_templates',
  'email_webhook_events',
  'subscription_plans',
  'promotional_offers',
  'damaged_goods_reports',
  'cron_job_executions',
  'ceo_birthday_profiles',
  'ceo_birthday_greetings',
];

const FORCE_RLS_TABLES = new Set([
  'businesses',
  'branches',
  'departments',
  'products',
  'rooms',
  'room_categories',
  'customers',
  'orders',
  'deliveries',
  'riders',
  'notifications',
  'licences',
  'subscription_invoices',
  'subscription_payments',
  'payment_webhook_events',
  'reservations',
  'customer_folios',
  'folio_charges',
  'payments',
  'department_orders',
  'order_items',
  'order_eta_history',
  'guest_registrations',
  'virtual_payment_accounts',
  'customer_notification_logs',
  'rider_assignments',
  'rider_cash_ledger',
  'delivery_issues',
  'delivery_location_updates',
  'bank_transfer_submissions',
  'business_payment_methods',
  'maintenance_requests',
  'maintenance_attachments',
  'maintenance_expenses',
  'maintenance_events',
  'platform_roles',
  'platform_staff_profiles',
  'platform_mfa_credentials',
  'platform_staff_invitations',
  'platform_staff_team_transfers',
  'business_restrictions',
  'support_ticket_escalations',
  'support_ticket_internal_notes',
  'support_ticket_attachments',
  'business_risk_assessments',
  'business_compliance_cases',
  'support_access_grants',
  'business_deletion_requests',
  'support_ticket_events',
  'support_sla_policies',
  'subscription_notifications',
  'email_delivery_logs',
  'business_verification_documents',
  'business_verification_history',
  'subscription_refund_requests',
  'gnv_reconciliation_records',
  'platform_health_snapshots',
  'platform_incidents',
  'platform_incident_events',
  'platform_alerts',
  'audit_logs',
  'employee_invitations',
  'subscriptions',
  'users',
  'sessions',
  'email_otp_codes',
  'support_tickets',
  'support_ticket_messages',
  'business_email_contacts',
  'ownership_transfers',
  'security_logs',
  'business_profiles',
  'product_categories',
  'customer_reviews',
  'employees',
  'shifts',
  'tables',
  'payment_provider_configs',
  'business_bank_accounts',
  'payroll_runs',
  'payroll_items',
  'password_reset_tokens',
  'platform_settings',
  'email_campaigns',
  'email_templates',
  'email_webhook_events',
  'subscription_plans',
  'promotional_offers',
  'damaged_goods_reports',
  'cron_job_executions',
  'ceo_birthday_profiles',
  'ceo_birthday_greetings',
]);

const ALL_COLUMNS = [
  'businesses.owner_user_id',
  'branches.status',
  'departments.status',
  'branches.manager_user_id',
  'branches.settings_json',
  'users.must_change_password',
  'employees.created_by_user_id',
  'employees.activated_at',
  'sessions.last_active_at',
  'sessions.absolute_expires_at',
  'sessions.mfa_verified_at',
  'sessions.portal_scope',
  'businesses.admin_status_locked',
  'support_tickets.current_tier',
  'support_tickets.team_super_admin_id',
  'support_tickets.severity',
  'support_tickets.target_role_slug',
  'support_tickets.sla_response_due_at',
  'support_tickets.client_tx_id',
  'support_ticket_attachments.storage_provider',
  'businesses.verification_submitted_at',
  'subscription_plans.billing_interval',
  'subscription_plans.upgrade_policy',
  'licences.revoked_at',
  'platform_subscription_ledger.reconciliation_status',
  'global_food_catalogue.brand',
  'global_food_catalogue.barcode',
  'global_food_catalogue.sku',
  'global_food_catalogue.size_label',
  'global_food_catalogue.bottle_volume_ml',
  'global_food_catalogue.serving_size_ml',
  'global_food_catalogue.available_sizes_json',
  'global_food_catalogue.is_fractional',
  'global_food_catalogue.abv',
  'room_categories.bed_type',
  'rooms.room_name',
  'rooms.bed_type',
  'rooms.max_occupancy',
  'rooms.facilities_json',
  'rooms.primary_image_url',
  'tables.department_id',
  'ceo_birthday_profiles.date_of_birth',
  'ceo_birthday_profiles.birthday_greetings_enabled',
  'ceo_birthday_greetings.lease_token',
  'ceo_birthday_greetings.lease_expires_at',
];

const ALL_INDEXES_033 = [
  'idx_global_catalogue_dept_cat',
  'idx_damaged_goods_biz_status',
  'idx_damaged_goods_biz_branch',
  'idx_damaged_goods_biz_dept',
  'idx_damaged_goods_client_tx_unique',
  'idx_cron_exec_key_started',
  'idx_cron_exec_status_started',
  'idx_expenses_biz_branch_date',
  'idx_expenses_biz_status',
  'idx_expenses_biz_cashier_session',
  'idx_payments_biz_status_type_created',
  'idx_payments_branch_status',
  'idx_payments_cashier_session',
  'idx_payments_order_id',
  'idx_payments_reservation_id',
  'idx_dept_orders_shift',
  'idx_dept_orders_escalation',
  'idx_stock_movements_shift_product',
  'idx_stock_movements_biz_type_created',
  'idx_stock_movements_biz_dept_created',
  'idx_recipes_biz',
  'idx_recipes_ingredient',
  'idx_menu_publish_logs_biz_pub',
  'idx_special_override_items_ov',
  'idx_po_biz_branch_created',
  'idx_poi_po_id',
  'idx_suppliers_biz_name',
  'idx_products_biz_active_qty',
  'idx_products_biz_type_active',
  'idx_notifications_biz_user_cat_created',
  'idx_sync_receipts_type_status_created',
  'idx_email_campaigns_created',
  'idx_reservations_biz_created',
  'idx_shifts_status_close',
  'idx_ceo_birthday_profiles_dob_enabled',
  'idx_ceo_birthday_greetings_year_status',
  'idx_ceo_birthday_greetings_biz_year',
];

const ALL_FUNCTIONS: Array<[string, { isSecDef: boolean; hosAppPoolExec: boolean; rlsRoleExec: boolean }]> = [
  ['prevent_audit_log_mutation()', { isSecDef: false, hosAppPoolExec: false, rlsRoleExec: false }],
  ['prevent_support_ticket_event_mutation()', { isSecDef: false, hosAppPoolExec: false, rlsRoleExec: false }],
  ['prevent_biz_verification_history_mutation()', { isSecDef: false, hosAppPoolExec: false, rlsRoleExec: false }],
  ['prevent_platform_ledger_delete()', { isSecDef: false, hosAppPoolExec: false, rlsRoleExec: false }],
  ['lookup_employee_invitation_by_token_hash(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: true }],
  ['rls_rider_owns_order_delivery(text)', { isSecDef: true, hosAppPoolExec: false, rlsRoleExec: true }],
  ['auth_check_email_exists(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  ['auth_lookup_login_user_by_email(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  ['auth_lookup_user_for_otp(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  [
    'auth_issue_email_otp(text, text, text, text, text, integer, timestamp with time zone, integer, boolean)',
    { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false },
  ],
  ['auth_get_active_email_otp(text, text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  ['auth_consume_or_increment_otp(text, text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  ['auth_resolve_session_by_token_hash(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  ['auth_get_user_session_ttl_meta(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  [
    'auth_create_user_session(text, text, text, text, text, text, text, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, text)',
    { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false },
  ],
  [
    'auth_touch_or_revoke_session(text, text, text, timestamp with time zone, timestamp with time zone)',
    { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false },
  ],
  ['auth_get_user_password_state(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  [
    'auth_update_user_password(text, text, boolean, boolean)',
    { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false },
  ],
  ['auth_mark_user_email_verified(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  [
    'auth_register_customer_account(text, text, text, text, text, text, text, integer)',
    { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false },
  ],
  ['auth_lookup_platform_mfa_user(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  [
    'auth_record_system_audit_log(text, text, text, text, text, text, text, text, text, text, text, text)',
    { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false },
  ],
  [
    'auth_record_system_email_delivery_log(text, text, text, text, text, text, text, text, text, text, text, text, timestamp with time zone, timestamp with time zone)',
    { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false },
  ],
  ['onboarding_lookup_registration_receipt(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  ['public_get_platform_qr_domain()', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  ['public_lookup_email_contact_by_token(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  [
    'public_update_email_preference_by_token(text, integer, integer)',
    { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false },
  ],
  ['public_resolve_qr_target(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
  ['public_opt_out_ceo_birthday_by_token(text)', { isSecDef: true, hosAppPoolExec: true, rlsRoleExec: false }],
];

const ALL_POLICIES = [
  'audit_logs.tenant_isolation_audit_logs',
  'platform_roles.platform_admin_only_platform_roles',
  'platform_staff_profiles.platform_admin_only_platform_staff_profiles',
  'platform_mfa_credentials.platform_admin_only_platform_mfa_credentials',
  'support_sla_policies.sla_policies_read_all',
  'support_sla_policies.sla_policies_admin_write',
  'email_delivery_logs.tenant_isolation_email_delivery_logs',
  'subscription_notifications.tenant_isolation_sub_notifications',
  'subscriptions.tenant_isolation_subscriptions',
  'gnv_reconciliation_records.platform_admin_only_gnv_reconciliation_records',
  'platform_subscription_ledger.tenant_or_platform_platform_subscription_ledger',
  'subscription_plans.hos_app_pool_read_subscription_plans',
  'businesses.hos_app_pool_read_active_businesses',
  'businesses.rls_enforced_businesses_access',
  'users.users_rls_isolation',
  'sessions.sessions_rls_isolation',
  'email_otp_codes.email_otp_codes_rls_isolation',
  'deliveries.customer_self_deliveries_select',
  'deliveries.rider_assigned_deliveries',
  'orders.rider_assigned_orders_select',
  'support_tickets.tenant_isolation_support_tickets',
  'support_ticket_messages.tenant_isolation_support_ticket_messages',
  'support_ticket_attachments.tenant_or_platform_support_ticket_attachments',
  'support_ticket_events.tenant_or_platform_support_ticket_events',
  'riders.rider_self_select',
  'riders.customer_assigned_riders_select',
  'branches.tenant_isolation_branches',
  'orders.tenant_isolation_orders',
  'deliveries.tenant_isolation_deliveries',
  'licences.tenant_isolation_licences',
  'notifications.tenant_isolation_notifications',
  'notifications.recipient_read_own_notifications',
  'notifications.recipient_update_own_notifications',
  'notifications.customer_self_notifications_insert',
  'payment_webhook_events.tenant_isolation_payment_webhook_events',
  'business_profiles.hos_app_pool_read_active_business_profiles',
  'business_profiles.tenant_isolation_business_profiles',
  'business_profiles.customer_read_business_profiles',
  'customers.tenant_isolation_customers_select',
  'customers.tenant_isolation_customers_insert',
  'customers.tenant_isolation_customers_update',
  'customers.tenant_isolation_customers_delete',
  'customers.customer_self_customers_select',
  'customers.customer_self_customers_update',
  'product_categories.tenant_isolation_product_categories',
  'product_categories.customer_read_product_categories',
  'customer_reviews.tenant_isolation_customer_reviews',
  'employees.tenant_isolation_employees',
  'shifts.tenant_isolation_shifts',
  'tables.tenant_isolation_tables',
  'payment_provider_configs.tenant_isolation_payment_provider_configs',
  'business_bank_accounts.tenant_isolation_business_bank_accounts',
  'payroll_runs.tenant_isolation_payroll_runs',
  'payroll_items.tenant_isolation_payroll_items',
  'password_reset_tokens.platform_admin_only_password_reset_tokens',
  'platform_settings.platform_admin_only_platform_settings',
  'platform_settings.tenant_read_public_platform_settings',
  'email_campaigns.platform_admin_only_email_campaigns',
  'email_templates.platform_admin_only_email_templates',
  'email_webhook_events.platform_admin_only_email_webhook_events',
  'subscription_plans.subscription_plans_rls_enforced_read',
  'subscription_plans.subscription_plans_platform_admin_write',
  'promotional_offers.promotional_offers_rls_enforced_read',
  'promotional_offers.promotional_offers_platform_admin_write',
  'damaged_goods_reports.tenant_isolation_damaged_goods_reports',
  'cron_job_executions.platform_admin_cron_job_executions',
  'ceo_birthday_profiles.ceo_self_birthday_profiles_isolation',
  'ceo_birthday_greetings.tenant_isolation_ceo_birthday_greetings',
];

interface SimulatedCatalogExtended extends SimulatedCatalog {
  policyExprs?: Map<string, { qual: string; withCheck: string; rolesArr?: string[]; command?: string }>;
  indexes?: Set<string>;
  resultTypes?: Map<string, string>;
  grants?: Array<{ table_name: string; grantee: string; privilege_type: string }>;
  poolProductsPurchasePriceSelect?: boolean;
  triggers?: Set<string>;
  fnConfigOverride?: Map<string, { fnConfig: string; publicExec?: boolean }>;
}

function buildComplete029Catalog(): SimulatedCatalogExtended {
  const tables = new Map<string, { rlsEnabled: boolean; forceRls: boolean }>();
  for (const t of ALL_TABLES) {
    tables.set(t, { rlsEnabled: true, forceRls: FORCE_RLS_TABLES.has(t) });
  }
  const functions = new Map<string, { isSecDef: boolean; hosAppPoolExec: boolean; rlsRoleExec: boolean }>();
  for (const [sig, meta] of ALL_FUNCTIONS) {
    functions.set(sig, { ...meta });
  }
  const roles = new Map<
    string,
    {
      isSuperuser: boolean;
      hasBypassRls: boolean;
      inheritEnabled: boolean;
      canLogin: boolean;
      hasRlsMember: boolean;
      hasRlsAmbientUsage: boolean;
      hasRlsSet: boolean;
      ownsPublicTables: boolean;
    }
  >();
  roles.set('hospitality_rls_enforced', {
    isSuperuser: false,
    hasBypassRls: false,
    inheritEnabled: true,
    canLogin: false,
    hasRlsMember: false,
    hasRlsAmbientUsage: false,
    hasRlsSet: false,
    ownsPublicTables: false,
  });
  roles.set('hos_app_pool', {
    isSuperuser: false,
    hasBypassRls: false,
    inheritEnabled: false,
    canLogin: true,
    hasRlsMember: true,
    hasRlsAmbientUsage: false,
    hasRlsSet: true,
    ownsPublicTables: false,
  });

  const resultTypes = new Map<string, string>([
    [
      'auth_lookup_login_user_by_email(text)',
      'TABLE(id text, ..., platform_account_status text, platform_employment_status text)',
    ],
  ]);

  return {
    tables,
    columns: new Set(ALL_COLUMNS),
    functions,
    policies: new Set(ALL_POLICIES),
    indexes: new Set(ALL_INDEXES_033),
    roles,
    policyExprs: new Map([
      [
        'notifications.customer_self_notifications_insert',
        {
          command: 'INSERT',
          rolesArr: ['hospitality_rls_enforced'],
          qual: '',
          withCheck:
            "(NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL AND recipient_user_id = NULLIF(current_setting('app.current_user_id', true), '') AND recipient_role = 'customer' AND (business_id IS NULL OR EXISTS (SELECT 1 FROM public.orders o WHERE o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '') AND o.business_id = notifications.business_id) OR EXISTS (SELECT 1 FROM public.reservations r WHERE r.customer_id = NULLIF(current_setting('app.current_customer_id', true), '') AND r.business_id = notifications.business_id) OR EXISTS (SELECT 1 FROM public.customer_folios cf WHERE cf.customer_id = NULLIF(current_setting('app.current_customer_id', true), '') AND cf.business_id = notifications.business_id)))",
        },
      ],
      [
        'damaged_goods_reports.tenant_isolation_damaged_goods_reports',
        {
          command: 'ALL',
          rolesArr: ['hospitality_rls_enforced'],
          qual: "(current_setting('app.is_platform_admin', true) = 'true' OR (NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL AND business_id = current_setting('app.current_business_id', true)))",
          withCheck: "(current_setting('app.is_platform_admin', true) = 'true' OR (NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL AND business_id = current_setting('app.current_business_id', true)))",
        },
      ],
      [
        'cron_job_executions.platform_admin_cron_job_executions',
        {
          command: 'ALL',
          rolesArr: ['hospitality_rls_enforced'],
          qual: "(current_setting('app.is_platform_admin', true) = 'true')",
          withCheck: "(current_setting('app.is_platform_admin', true) = 'true')",
        },
      ],
      [
        'ceo_birthday_greetings.tenant_isolation_ceo_birthday_greetings',
        {
          command: 'ALL',
          rolesArr: ['hospitality_rls_enforced'],
          qual: "(current_setting('app.is_platform_admin', true) = 'true' OR (NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL AND business_id = current_setting('app.current_business_id', true)))",
          withCheck: "(current_setting('app.is_platform_admin', true) = 'true' OR (NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL AND business_id = current_setting('app.current_business_id', true)))",
        },
      ],
      [
        'ceo_birthday_profiles.ceo_self_birthday_profiles_isolation',
        {
          command: 'ALL',
          rolesArr: ['hospitality_rls_enforced'],
          qual: "(current_setting('app.is_platform_admin', true) = 'true' OR (NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL AND business_id = NULLIF(current_setting('app.current_business_id', true), '') AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL AND user_id = NULLIF(current_setting('app.current_user_id', true), '') AND EXISTS (SELECT 1 FROM public.businesses b JOIN public.users u ON u.id = b.owner_user_id WHERE b.id = ceo_birthday_profiles.business_id AND u.id = ceo_birthday_profiles.user_id AND u.portal_type = 'ceo')))",
          withCheck: "(current_setting('app.is_platform_admin', true) = 'true' OR (NULLIF(current_setting('app.current_business_id', true), '') IS NOT NULL AND business_id = NULLIF(current_setting('app.current_business_id', true), '') AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL AND user_id = NULLIF(current_setting('app.current_user_id', true), '') AND EXISTS (SELECT 1 FROM public.businesses b JOIN public.users u ON u.id = b.owner_user_id WHERE b.id = ceo_birthday_profiles.business_id AND u.id = ceo_birthday_profiles.user_id AND u.portal_type = 'ceo')))",
        },
      ],
    ]),
    resultTypes,
    grants: [
      { table_name: 'damaged_goods_reports', grantee: 'hospitality_rls_enforced', privilege_type: 'SELECT' },
      { table_name: 'damaged_goods_reports', grantee: 'hospitality_rls_enforced', privilege_type: 'INSERT' },
      { table_name: 'damaged_goods_reports', grantee: 'hospitality_rls_enforced', privilege_type: 'UPDATE' },
      { table_name: 'damaged_goods_reports', grantee: 'hospitality_rls_enforced', privilege_type: 'DELETE' },
      { table_name: 'cron_job_executions', grantee: 'hospitality_rls_enforced', privilege_type: 'SELECT' },
      { table_name: 'cron_job_executions', grantee: 'hospitality_rls_enforced', privilege_type: 'INSERT' },
      { table_name: 'cron_job_executions', grantee: 'hospitality_rls_enforced', privilege_type: 'UPDATE' },
      { table_name: 'cron_job_executions', grantee: 'hospitality_rls_enforced', privilege_type: 'DELETE' },
      { table_name: 'ceo_birthday_profiles', grantee: 'hospitality_rls_enforced', privilege_type: 'SELECT' },
      { table_name: 'ceo_birthday_profiles', grantee: 'hospitality_rls_enforced', privilege_type: 'INSERT' },
      { table_name: 'ceo_birthday_profiles', grantee: 'hospitality_rls_enforced', privilege_type: 'UPDATE' },
      { table_name: 'ceo_birthday_profiles', grantee: 'hospitality_rls_enforced', privilege_type: 'DELETE' },
      { table_name: 'ceo_birthday_greetings', grantee: 'hospitality_rls_enforced', privilege_type: 'SELECT' },
      { table_name: 'ceo_birthday_greetings', grantee: 'hospitality_rls_enforced', privilege_type: 'INSERT' },
      { table_name: 'ceo_birthday_greetings', grantee: 'hospitality_rls_enforced', privilege_type: 'UPDATE' },
      { table_name: 'ceo_birthday_greetings', grantee: 'hospitality_rls_enforced', privilege_type: 'DELETE' },
    ],
    poolProductsPurchasePriceSelect: false,
    triggers: new Set(['notifications.trg_notifications_recipient_fields_guard']),
    fnConfigOverride: new Map(),
  } as SimulatedCatalogExtended;
}

function makeCatalogRunner(catalog: SimulatedCatalogExtended): PgQueryable {
  return {
    async query(sql: string) {
      if (sql.includes('AS rls_019_service_role_cnt')) {
        return {
          rows: [
            {
              table_cnt: 6,
              col_cnt: 1,
              rls_cnt: 1,
              perf_idx_cnt: 1,
              integrity_cnt: 1,
              reg_stage_cnt: 1,
              deliv_cnt: 1,
              ent_013_cnt: 1,
              rls_014_cnt: 1,
              rate_limit_016_cnt: 1,
              trial_017_cnt: 1,
              rls_018_pol_cnt: 1,
              rls_018_legacy_cnt: 0,
              rls_018_enabled_cnt: 1,
              rls_018_unwanted_cnt: 0,
              rls_019_service_role_cnt: 0,
              rls_018_grants_cnt: 4,
            },
          ],
        };
      }
      if (sql.includes('FROM pg_tables') && sql.includes("tablename = 'trial_claims'")) {
        return { rows: [{ rowsecurity: true }] };
      }
      if (sql.includes('FROM pg_policies')) {
        return {
          rows: [
            {
              policyname: 'trial_claims_tenant_isolation',
              permissive: 'PERMISSIVE',
              roles_arr: ['hospitality_rls_enforced'],
              cmd: 'ALL',
              qual: VALID_STRICT_EXPR,
              with_check: VALID_STRICT_EXPR,
            },
          ],
        };
      }
      if (sql.includes('FROM information_schema.role_table_grants')) {
        if (sql.includes("table_name = 'trial_claims'")) {
          return {
            rows: [
              { grantee: 'hospitality_rls_enforced', privilege_type: 'SELECT' },
              { grantee: 'hospitality_rls_enforced', privilege_type: 'INSERT' },
              { grantee: 'hospitality_rls_enforced', privilege_type: 'UPDATE' },
              { grantee: 'hospitality_rls_enforced', privilege_type: 'DELETE' },
            ],
          };
        }
        return { rows: catalog.grants ?? [] };
      }
      if (sql.includes('pool_products_purchase_price_select')) {
        return { rows: [{ pool_products_purchase_price_select: Boolean(catalog.poolProductsPurchasePriceSelect) }] };
      }
      if (sql.includes('FROM pg_catalog.pg_trigger')) {
        return {
          rows: Array.from(catalog.triggers ?? []).map((pair) => {
            const [table_name, trigger_name] = pair.split('.');
            return { table_name, trigger_name };
          }),
        };
      }
      if (sql.includes('FROM pg_catalog.pg_indexes')) {
        return {
          rows: Array.from(catalog.indexes ?? []).map((index_name) => ({ index_name })),
        };
      }
      if (sql.includes('c.relforcerowsecurity AS force_rls')) {
        return {
          rows: Array.from(catalog.tables.entries()).map(([table_name, meta]) => ({
            table_name,
            rls_enabled: meta.rlsEnabled,
            force_rls: meta.forceRls,
          })),
        };
      }
      if (sql.includes('FROM pg_catalog.pg_attribute a')) {
        return {
          rows: Array.from(catalog.columns).map((pair) => {
            const [table_name, column_name] = pair.split('.');
            return { table_name, column_name };
          }),
        };
      }
      if (sql.includes('FROM pg_catalog.pg_proc p')) {
        return {
          rows: Array.from(catalog.functions.entries()).map(([sig, meta]) => {
            const idx = sig.indexOf('(');
            const ov = catalog.fnConfigOverride?.get(sig);
            return {
              function_name: sig.slice(0, idx),
              arg_types: sig.slice(idx + 1, -1),
              result_types: catalog.resultTypes?.get(sig) || 'text',
              is_secdef: meta.isSecDef,
              fn_config: ov?.fnConfig ?? (meta.isSecDef ? 'search_path=pg_catalog' : ''),
              public_exec: ov?.publicExec ?? false,
              anon_exec: false,
              auth_exec: false,
              service_exec: false,
              hos_app_pool_exec: meta.hosAppPoolExec,
              rls_role_exec: meta.rlsRoleExec,
            };
          }),
        };
      }
      if (sql.includes('FROM pg_catalog.pg_policies')) {
        return {
          rows: Array.from(catalog.policies).map((pair) => {
            const [table_name, policy_name] = pair.split('.');
            const expr = catalog.policyExprs?.get(pair);
            const defaultRole = policy_name.startsWith('hos_app_pool_') ? 'hos_app_pool' : 'hospitality_rls_enforced';
            return {
              table_name,
              policy_name,
              command: expr?.command ?? (policy_name === 'customer_self_notifications_insert' ? 'INSERT' : 'ALL'),
              roles_arr: expr?.rolesArr ?? [defaultRole],
              qual: expr?.qual ?? VALID_STRICT_EXPR,
              with_check: expr?.withCheck ?? VALID_STRICT_EXPR,
            };
          }),
        };
      }
      if (sql.includes("WHERE r.rolname IN ('hos_app_pool', 'hospitality_rls_enforced')")) {
        return {
          rows: Array.from(catalog.roles.entries()).map(([role_name, meta]) => ({
            role_name,
            is_superuser: meta.isSuperuser,
            has_bypass_rls: meta.hasBypassRls,
            inherit_enabled: meta.inheritEnabled,
            can_login: meta.canLogin,
            has_rls_member: meta.hasRlsMember,
            has_rls_ambient_usage: meta.hasRlsAmbientUsage,
            has_rls_set: meta.hasRlsSet,
            owns_public_tables: meta.ownsPublicTables,
          })),
        };
      }
      return { rows: [] };
    },
  };
}

describe('Schema 020-029 Readiness Verification & Fail-Closed Diagnostics', () => {
  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
  });

  it('1. Accepts a complete Migration 029 schema cleanly via verifyProductionSchema020To029 and evaluatePgReadiness', async () => {
    const runner = makeCatalogRunner(buildComplete029Catalog());
    const diag = await verifyProductionSchema020To029(runner);
    expect(diag.valid).toBe(true);
    expect(diag.reasons).toEqual([]);
    expect(diag.failedChecks).toEqual([]);

    const evalRes = await evaluatePgReadiness(runner);
    expect(evalRes.ready).toBe(true);
    expect(evalRes.ready019).toBe(true);
    expect(evalRes.reasons).toEqual([]);
  });

  it('2. Rejects Migration 024 baseline schema when Migrations 025-029 are missing', async () => {
    const cat = buildComplete029Catalog();
    // Keep only <= 024 objects
    for (const t of [...cat.tables.keys()]) {
      if (
        !['employee_invitations', 'ownership_transfers', 'security_logs', 'maintenance_requests', 'maintenance_attachments', 'maintenance_expenses', 'maintenance_events', 'audit_logs', 'subscriptions', 'users', 'sessions', 'email_otp_codes', 'support_tickets', 'support_ticket_messages', 'business_email_contacts', 'subscription_notifications', 'email_delivery_logs'].includes(t)
      ) {
        cat.tables.delete(t);
      }
    }
    for (const forceTbl of ['audit_logs', 'employee_invitations', 'subscriptions', 'users', 'sessions', 'email_otp_codes']) {
      cat.tables.set(forceTbl, { rlsEnabled: true, forceRls: false });
    }
    for (const col of [...cat.columns]) {
      if (
        col.startsWith('sessions.') ||
        col.startsWith('support_tickets.') ||
        col.startsWith('subscription_plans.') ||
        col.startsWith('licences.') ||
        col.startsWith('platform_subscription_ledger.') ||
        col === 'businesses.admin_status_locked' ||
        col === 'businesses.verification_submitted_at' ||
        col === 'support_ticket_attachments.storage_provider'
      ) {
        cat.columns.delete(col);
      }
    }
    for (const sig of [...cat.functions.keys()]) {
      if (!sig.startsWith('prevent_audit_log_mutation')) {
        cat.functions.delete(sig);
      }
    }
    cat.policies.clear();
    cat.roles.delete('hos_app_pool');

    const res = await evaluatePgReadiness(makeCatalogRunner(cat));
    expect(res.ready019).toBe(true);
    expect(res.ready).toBe(false);
    expect(res.extendedSchemaDiag?.failedChecks).toContain('table:025:platform_roles');
    expect(res.extendedSchemaDiag?.failedChecks).toContain('table:026:support_ticket_events');
    expect(res.extendedSchemaDiag?.failedChecks).toContain('table:027:business_verification_documents');
    expect(res.extendedSchemaDiag?.failedChecks).toContain('force_rls:028:audit_logs');
    expect(res.extendedSchemaDiag?.failedChecks).toContain('role:029:hos_app_pool');
  });

  it('3. Rejects incomplete Migration 025, 026, 027, 028, and 029 states individually', async () => {
    // 025 incomplete: missing sessions.mfa_verified_at & platform_mfa_credentials
    const c025 = buildComplete029Catalog();
    c025.columns.delete('sessions.mfa_verified_at');
    c025.tables.delete('platform_mfa_credentials');
    const r025 = await evaluatePgReadiness(makeCatalogRunner(c025));
    expect(r025.ready).toBe(false);
    expect(r025.extendedSchemaDiag?.failedChecks).toContain('table:025:platform_mfa_credentials');
    expect(r025.extendedSchemaDiag?.failedChecks).toContain('column:025:sessions.mfa_verified_at');

    // 026 incomplete: missing support_sla_policies & sla_response_due_at
    const c026 = buildComplete029Catalog();
    c026.tables.delete('support_sla_policies');
    c026.columns.delete('support_tickets.sla_response_due_at');
    c026.policies.delete('email_delivery_logs.tenant_isolation_email_delivery_logs');
    const r026 = await evaluatePgReadiness(makeCatalogRunner(c026));
    expect(r026.ready).toBe(false);
    expect(r026.extendedSchemaDiag?.failedChecks).toContain('table:026:support_sla_policies');
    expect(r026.extendedSchemaDiag?.failedChecks).toContain('column:026:support_tickets.sla_response_due_at');
    expect(r026.extendedSchemaDiag?.failedChecks).toContain('policy:026:email_delivery_logs.tenant_isolation_email_delivery_logs');

    // 027 incomplete: missing gnv_reconciliation_records & prevent_platform_ledger_delete
    const c027 = buildComplete029Catalog();
    c027.tables.delete('gnv_reconciliation_records');
    c027.functions.delete('prevent_platform_ledger_delete()');
    const r027 = await evaluatePgReadiness(makeCatalogRunner(c027));
    expect(r027.ready).toBe(false);
    expect(r027.extendedSchemaDiag?.failedChecks).toContain('table:027:gnv_reconciliation_records');
    expect(r027.extendedSchemaDiag?.failedChecks).toContain('function:027:prevent_platform_ledger_delete()');

    // 028 incomplete: missing invitation lookup RPC or FORCE RLS on subscriptions
    const c028 = buildComplete029Catalog();
    c028.functions.delete('lookup_employee_invitation_by_token_hash(text)');
    c028.tables.set('subscriptions', { rlsEnabled: true, forceRls: false });
    const r028 = await evaluatePgReadiness(makeCatalogRunner(c028));
    expect(r028.ready).toBe(false);
    expect(r028.extendedSchemaDiag?.failedChecks).toContain('force_rls:028:subscriptions');
    expect(r028.extendedSchemaDiag?.failedChecks).toContain(
      'function:028:lookup_employee_invitation_by_token_hash(text)'
    );

    // 029 incomplete: missing rider policy, missing EXECUTE grant on auth_lookup_login_user_by_email, and ambient USAGE inheritance
    const c029 = buildComplete029Catalog();
    c029.policies.delete('deliveries.rider_assigned_deliveries');
    c029.functions.set('auth_lookup_login_user_by_email(text)', {
      isSecDef: true,
      hosAppPoolExec: false,
      rlsRoleExec: false,
    });
    c029.roles.set('hos_app_pool', {
      isSuperuser: false,
      hasBypassRls: false,
      inheritEnabled: false,
      canLogin: true,
      hasRlsMember: true,
      hasRlsAmbientUsage: true,
      hasRlsSet: true,
      ownsPublicTables: false,
    });
    const r029 = await evaluatePgReadiness(makeCatalogRunner(c029));
    expect(r029.ready).toBe(false);
    expect(r029.extendedSchemaDiag?.failedChecks).toContain('policy:029:deliveries.rider_assigned_deliveries');
    expect(r029.extendedSchemaDiag?.failedChecks).toContain(
      'function_grant_hos_app_pool:029:auth_lookup_login_user_by_email'
    );
    expect(r029.extendedSchemaDiag?.failedChecks).toContain(
      'role_membership:029:hos_app_pool_to_hospitality_rls_enforced'
    );

    const noSetRole = buildComplete029Catalog();
    const noSetRoleMeta = noSetRole.roles.get('hos_app_pool');
    if (!noSetRoleMeta) throw new Error('Test catalog is missing hos_app_pool.');
    noSetRoleMeta.hasRlsSet = false;
    const noSetRoleResult = await evaluatePgReadiness(makeCatalogRunner(noSetRole));
    expect(noSetRoleResult.extendedSchemaDiag?.failedChecks).toContain(
      'role_membership:029:hos_app_pool_to_hospitality_rls_enforced'
    );

    const noLogin = buildComplete029Catalog();
    const noLoginMeta = noLogin.roles.get('hos_app_pool');
    if (!noLoginMeta) throw new Error('Test catalog is missing hos_app_pool.');
    noLoginMeta.canLogin = false;
    const noLoginResult = await evaluatePgReadiness(makeCatalogRunner(noLogin));
    expect(noLoginResult.extendedSchemaDiag?.failedChecks).toContain('role_attrs:029:hos_app_pool');

    const tableOwner = buildComplete029Catalog();
    const tableOwnerMeta = tableOwner.roles.get('hos_app_pool');
    if (!tableOwnerMeta) throw new Error('Test catalog is missing hos_app_pool.');
    tableOwnerMeta.ownsPublicTables = true;
    const tableOwnerResult = await evaluatePgReadiness(makeCatalogRunner(tableOwner));
    expect(tableOwnerResult.extendedSchemaDiag?.failedChecks).toContain('role_ownership:029:hos_app_pool');
  });

  it('4. Rejects missing SECURITY DEFINER flag, missing FORCE RLS, and privileged database identity', async () => {
    const missingSecDef = buildComplete029Catalog();
    missingSecDef.functions.set('public_resolve_qr_target(text)', {
      isSecDef: false,
      hosAppPoolExec: true,
      rlsRoleExec: false,
    });
    const resSecDef = await evaluatePgReadiness(makeCatalogRunner(missingSecDef));
    expect(resSecDef.ready).toBe(false);
    expect(resSecDef.extendedSchemaDiag?.failedChecks).toContain('function_secdef:029:public_resolve_qr_target');

    const missingForceRls = buildComplete029Catalog();
    missingForceRls.tables.set('users', { rlsEnabled: true, forceRls: false });
    const resForce = await evaluatePgReadiness(makeCatalogRunner(missingForceRls));
    expect(resForce.ready).toBe(false);
    expect(resForce.extendedSchemaDiag?.failedChecks).toContain('force_rls:029:users');

    const wrongRoleDiag = await inspectPgRuntimeRole({
      async query() {
        return {
          rows: [
            {
              current_user: 'postgres',
              session_user: 'postgres',
              role_name: 'postgres',
              is_superuser: false,
              has_bypass_rls: true,
              can_create_db: true,
              can_create_role: true,
              inherit_enabled: true,
              member_of_rls_role: true,
            },
          ],
        };
      },
    });
    expect(wrongRoleDiag.restrictedRuntimeCompliant).toBe(false);
    expect(wrongRoleDiag.reasons.some((r) => r.includes('postgres'))).toBe(true);
    expect(wrongRoleDiag.reasons.some((r) => r.includes('BYPASSRLS'))).toBe(true);
  });

  it('5. Rejects Migration 030 regressions: legacy permissive policies, IS NULL fallbacks, missing FORCE RLS on businesses, and stale login RPC signature', async () => {
    const legacyBizCat = buildComplete029Catalog();
    legacyBizCat.policies.add('businesses.app_server_access_businesses');
    legacyBizCat.policies.add('sessions.tenant_isolation_sessions');
    legacyBizCat.tables.set('businesses', { rlsEnabled: true, forceRls: false });
    const legacyRes = await evaluatePgReadiness(makeCatalogRunner(legacyBizCat));
    expect(legacyRes.ready).toBe(false);
    expect(legacyRes.extendedSchemaDiag?.failedChecks).toContain('legacy_policy:030:businesses.app_server_access_businesses');
    expect(legacyRes.extendedSchemaDiag?.failedChecks).toContain('legacy_policy:030:sessions.tenant_isolation_sessions');
    expect(legacyRes.extendedSchemaDiag?.failedChecks).toContain('force_rls:030:businesses');

    const nullFallbackCat = buildComplete029Catalog();
    nullFallbackCat.policyExprs?.set('orders.tenant_isolation_orders', {
      qual: "(current_setting('app.current_business_id'::text, true) IS NULL OR business_id = current_setting('app.current_business_id'::text, true))",
      withCheck: VALID_STRICT_EXPR,
    });
    const nullRes = await evaluatePgReadiness(makeCatalogRunner(nullFallbackCat));
    expect(nullRes.ready).toBe(false);
    expect(nullRes.extendedSchemaDiag?.failedChecks).toContain('null_fallback_policy:031:orders.tenant_isolation_orders');

    const staleRpcCat = buildComplete029Catalog();
    staleRpcCat.resultTypes?.set('auth_lookup_login_user_by_email(text)', 'TABLE(id text, email text)');
    const staleRpcRes = await evaluatePgReadiness(makeCatalogRunner(staleRpcCat));
    expect(staleRpcRes.ready).toBe(false);
    expect(staleRpcRes.extendedSchemaDiag?.failedChecks).toContain('function_signature:030:auth_lookup_login_user_by_email');
  });

  it('6. Rejects Migration 031 regressions dynamically across ALL public tables, grants, triggers, and SECURITY DEFINERs', async () => {
    const publicPolicyCat = buildComplete029Catalog();
    publicPolicyCat.policies.add('business_profiles.tenant_isolation_business_profiles');
    publicPolicyCat.policyExprs?.set('business_profiles.tenant_isolation_business_profiles', {
      qual: "(current_setting('app.current_business_id'::text, true) IS NULL OR business_id = current_setting('app.current_business_id'::text, true))",
      withCheck: VALID_STRICT_EXPR,
      rolesArr: ['public'],
    });
    const rPub = await evaluatePgReadiness(makeCatalogRunner(publicPolicyCat));
    expect(rPub.ready).toBe(false);
    expect(rPub.extendedSchemaDiag?.failedChecks).toContain(
      'public_role_policy:031:business_profiles.tenant_isolation_business_profiles'
    );
    expect(rPub.extendedSchemaDiag?.failedChecks).toContain(
      'null_fallback_policy:031:business_profiles.tenant_isolation_business_profiles'
    );

    const unrestrictedCat = buildComplete029Catalog();
    unrestrictedCat.policies.add('password_reset_tokens.app_server_access_password_reset_tokens');
    unrestrictedCat.policyExprs?.set('password_reset_tokens.app_server_access_password_reset_tokens', {
      qual: 'true',
      withCheck: 'true',
    });
    unrestrictedCat.tables.set('shifts', { rlsEnabled: true, forceRls: false });
    unrestrictedCat.grants = [{ table_name: 'employees', grantee: 'hos_app_pool', privilege_type: 'SELECT' }];
    unrestrictedCat.poolProductsPurchasePriceSelect = true;
    unrestrictedCat.triggers?.delete('notifications.trg_notifications_recipient_fields_guard');
    unrestrictedCat.fnConfigOverride?.set('auth_lookup_login_user_by_email(text)', {
      fnConfig: '',
      publicExec: true,
    });

    const rUnres = await evaluatePgReadiness(makeCatalogRunner(unrestrictedCat));
    expect(rUnres.ready).toBe(false);
    expect(rUnres.extendedSchemaDiag?.failedChecks).toContain(
      'legacy_policy:030:password_reset_tokens.app_server_access_password_reset_tokens'
    );
    expect(rUnres.extendedSchemaDiag?.failedChecks).toContain(
      'unrestricted_policy:031:password_reset_tokens.app_server_access_password_reset_tokens'
    );
    expect(rUnres.extendedSchemaDiag?.failedChecks).toContain('force_rls:031:shifts');
    expect(rUnres.extendedSchemaDiag?.failedChecks).toContain('unexpected_pool_grant:031:employees.SELECT');
    expect(rUnres.extendedSchemaDiag?.failedChecks).toContain('pool_col_grant:031:products.purchase_price');
    expect(rUnres.extendedSchemaDiag?.failedChecks).toContain(
      'trigger:031:notifications.trg_notifications_recipient_fields_guard'
    );
    expect(rUnres.extendedSchemaDiag?.failedChecks).toContain(
      'secdef_search_path:031:auth_lookup_login_user_by_email(text)'
    );
    expect(rUnres.extendedSchemaDiag?.failedChecks).toContain(
      'secdef_broad_exec:031:auth_lookup_login_user_by_email(text)'
    );
  });

  it('7. Requires customer notification inserts to be self-owned and associated with the customer tenant', async () => {
    const missingPolicy = buildComplete029Catalog();
    missingPolicy.policies.delete('notifications.customer_self_notifications_insert');
    const missingRes = await evaluatePgReadiness(makeCatalogRunner(missingPolicy));
    expect(missingRes.ready).toBe(false);
    expect(missingRes.extendedSchemaDiag?.failedChecks).toContain(
      'policy:032:notifications.customer_self_notifications_insert'
    );

    const unsafePolicy = buildComplete029Catalog();
    unsafePolicy.policyExprs?.set('notifications.customer_self_notifications_insert', {
      command: 'ALL',
      rolesArr: ['public'],
      qual: 'true',
      withCheck: 'true',
    });
    const unsafeRes = await evaluatePgReadiness(makeCatalogRunner(unsafePolicy));
    expect(unsafeRes.ready).toBe(false);
    expect(unsafeRes.extendedSchemaDiag?.failedChecks).toContain(
      'notification_insert_scope:032:notifications.customer_self_notifications_insert'
    );
  });

  it('8. Rejects incomplete Migration 033 objects, missing indexes, weakened RLS/policies, and improper grants', async () => {
    const missingTblCat = buildComplete029Catalog();
    missingTblCat.tables.delete('damaged_goods_reports');
    missingTblCat.columns.delete('rooms.primary_image_url');
    missingTblCat.indexes?.delete('idx_payments_biz_status_type_created');
    const missingRes = await evaluatePgReadiness(makeCatalogRunner(missingTblCat));
    expect(missingRes.ready).toBe(false);
    expect(missingRes.extendedSchemaDiag?.failedChecks).toContain('table:033:damaged_goods_reports');
    expect(missingRes.extendedSchemaDiag?.failedChecks).toContain('column:033:rooms.primary_image_url');
    expect(missingRes.extendedSchemaDiag?.failedChecks).toContain('index:033:idx_payments_biz_status_type_created');

    const weakRlsCat = buildComplete029Catalog();
    weakRlsCat.tables.set('cron_job_executions', { rlsEnabled: true, forceRls: false });
    weakRlsCat.policyExprs?.set('cron_job_executions.platform_admin_cron_job_executions', {
      command: 'ALL',
      rolesArr: ['hospitality_rls_enforced'],
      qual: "(current_setting('app.current_business_id', true) = 'biz_1')",
      withCheck: "(current_setting('app.is_platform_admin', true) = 'true')",
    });
    weakRlsCat.grants = [
      ...(weakRlsCat.grants || []).filter(
        (g) => !(g.table_name === 'cron_job_executions' && g.privilege_type === 'INSERT')
      ),
      { table_name: 'damaged_goods_reports', grantee: 'hos_app_pool', privilege_type: 'SELECT' },
    ];
    const weakRes = await evaluatePgReadiness(makeCatalogRunner(weakRlsCat));
    expect(weakRes.ready).toBe(false);
    expect(weakRes.extendedSchemaDiag?.failedChecks).toContain('force_rls:033:cron_job_executions');
    expect(weakRes.extendedSchemaDiag?.failedChecks).toContain(
      'policy_scope:033:cron_job_executions.platform_admin_cron_job_executions'
    );
    expect(weakRes.extendedSchemaDiag?.failedChecks).toContain('grant_rls_role:033:cron_job_executions');
    expect(weakRes.extendedSchemaDiag?.failedChecks).toContain(
      'unexpected_pool_grant:031:damaged_goods_reports.SELECT'
    );
  });
});
