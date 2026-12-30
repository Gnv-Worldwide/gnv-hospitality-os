import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { Pool, types, type PoolClient } from 'pg';
import { SQLITE_SCHEMA_SQL } from './schema';

const require = createRequire(import.meta.url);

export interface DbRunResult {
  changes: number;
}

export interface DbStatement {
  get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]>;
  run(...params: unknown[]): Promise<DbRunResult>;
}

export interface DbClient {
  readonly dialect: 'postgres' | 'sqlite';
  readonly rlsContext?: 'tenant' | 'platform' | 'customer' | 'rider';
  prepare(sql: string): DbStatement;
  exec(sql: string): Promise<void>;
}

export interface PgRuntimeRoleDiagnostic {
  dialect: 'postgres' | 'sqlite';
  roleName: string;
  currentUser: string;
  sessionUser: string;
  isSuperuser: boolean;
  hasBypassRls: boolean;
  canCreateDb: boolean;
  canCreateRole: boolean;
  inheritEnabled: boolean;
  memberOfRlsRole: boolean;
  canSetRlsRole: boolean;
  ownsPublicTables: boolean;
  expectedRole: 'hos_app_pool';
  restrictedRuntimeCompliant: boolean;
  enforcementMode: 'strict_enforced' | 'advisory';
  reasons: string[];
}

let envLoaded = false;
function loadDotEnvIfNeeded(): void {
  if (envLoaded) return;
  envLoaded = true;
  if (process.env.HOSPITALITY_DB_PATH) return;

  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const key = m[1];
      if (process.env[key]) continue;
      let val = m[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
  } catch {
    // Non-fatal: rely on existing process.env
  }
}

let pgTypesConfigured = false;
function configurePgTypes(): void {
  if (pgTypesConfigured) return;
  pgTypesConfigured = true;
  // NUMERIC / DECIMAL -> JS number
  types.setTypeParser(1700, (val: string) => parseFloat(val));
  // INT8 / BIGINT (COUNT, etc.) -> JS number
  types.setTypeParser(20, (val: string) => Number(val));
  // TIMESTAMPTZ & TIMESTAMP -> ISO string (matching SQLite TEXT ISO timestamps)
  types.setTypeParser(1184, (val: string) => new Date(val).toISOString());
  types.setTypeParser(1114, (val: string) => new Date(val).toISOString());
}

/**
 * Translates portable SQLite-flavored SQL used across the repository into valid PostgreSQL SQL.
 * Converts ?, SQLite datetime/date/strftime/GROUP_CONCAT, and reserved `do` alias outside string literals.
 */
export function translateSqlForPg(rawSql: string): string {
  let sql = rawSql
    .replace(/\bdepartment_orders\s+do\b/g, 'department_orders dq')
    .replace(/\bdo\./g, 'dq.')
    .replace(/datetime\(\s*'now'\s*,\s*'([^']+)'\s*\)/gi, "(NOW() + INTERVAL '$1')")
    .replace(/datetime\(\s*'now'\s*\)/gi, 'NOW()')
    .replace(/datetime\(\s*\?\s*\)/gi, '(?::timestamptz)')
    .replace(/datetime\(\s*([A-Za-z0-9_.]+)\s*\)/gi, '(($1)::timestamptz)')
    .replace(/(?<![A-Za-z0-9_])date\(\s*'now'\s*\)/gi, 'CURRENT_DATE')
    .replace(/(?<![A-Za-z0-9_])date\(\s*([A-Za-z0-9_.]+)\s*\)/gi, '(($1)::date)')
    .replace(
      /strftime\(\s*'%Y-%m'\s*,\s*'now'\s*,\s*'([^']+)'\s*\)/gi,
      "to_char(NOW() + INTERVAL '$1', 'YYYY-MM')"
    )
    .replace(/strftime\(\s*'%Y-%m'\s*,\s*'now'\s*\)/gi, "to_char(NOW(), 'YYYY-MM')")
    .replace(
      /strftime\(\s*'%Y-%m'\s*,\s*([^)]+?)\s*\)/gi,
      "to_char(($1)::timestamptz, 'YYYY-MM')"
    )
    .replace(/strftime\(\s*'%Y'\s*,\s*'now'\s*\)/gi, "to_char(NOW(), 'YYYY')")
    .replace(/strftime\(\s*'%Y'\s*,\s*([^)]+?)\s*\)/gi, "to_char(($1)::timestamptz, 'YYYY')")
    .replace(
      /GROUP_CONCAT\(\s*DISTINCT\s+([^)]+?)\s*\)/gi,
      "STRING_AGG(DISTINCT ($1)::text, ',')"
    )
    .replace(
      /GROUP_CONCAT\(\s*([^,]+?)\s*,\s*('[^']*')\s*\)/gi,
      'STRING_AGG(($1)::text, $2)'
    );

  // Convert positional ? placeholders outside single-quoted string literals to $1, $2, ...
  let out = '';
  let paramIdx = 0;
  let inSingleQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "'";
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
    } else if (ch === '?' && !inSingleQuote) {
      paramIdx++;
      out += `$${paramIdx}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function normalizePgParams(params: unknown[]): unknown[] {
  return params.map((p) => (p === undefined ? null : p));
}

function isTransientPoolQueryError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('connection timeout') ||
    msg.includes('connection terminated') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset')
  );
}

function createPgClient(
  queryable: Pool | PoolClient,
  allowReadRetry = false,
  rlsContext?: 'tenant' | 'platform' | 'customer' | 'rider'
): DbClient {
  const runRead = async (pgSql: string, params: unknown[]) => {
    try {
      return await queryable.query(pgSql, params);
    } catch (err) {
      if (allowReadRetry && isTransientPoolQueryError(err)) {
        await new Promise((r) => setTimeout(r, 120));
        return await queryable.query(pgSql, params);
      }
      throw err;
    }
  };

  return {
    dialect: 'postgres',
    rlsContext,
    prepare(sql: string): DbStatement {
      const pgSql = translateSqlForPg(sql);
      return {
        async get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined> {
          const res = await runRead(pgSql, normalizePgParams(params));
          return res.rows[0] as T | undefined;
        },
        async all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]> {
          const res = await runRead(pgSql, normalizePgParams(params));
          return res.rows as T[];
        },
        async run(...params: unknown[]): Promise<DbRunResult> {
          const res = await queryable.query(pgSql, normalizePgParams(params));
          return { changes: res.rowCount ?? 0 };
        },
      };
    },
    async exec(sql: string): Promise<void> {
      await queryable.query(sql);
    },
  };
}

function createSqliteClient(rawDb: NodeDatabaseSync): DbClient {
  return {
    dialect: 'sqlite',
    prepare(sql: string): DbStatement {
      const stmt = rawDb.prepare(sql);
      return {
        async get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined> {
          return stmt.get(...(params as never[])) as T | undefined;
        },
        async all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]> {
          return stmt.all(...(params as never[])) as T[];
        },
        async run(...params: unknown[]): Promise<DbRunResult> {
          const info = stmt.run(...(params as never[])) as { changes?: number | bigint };
          return { changes: Number(info?.changes ?? 0) };
        },
      };
    },
    async exec(sql: string): Promise<void> {
      rawDb.exec(sql);
    },
  };
}

const globalForDb = globalThis as unknown as {
  __hospitalityPgPool?: Pool;
  __hospitalityPgReady?: Promise<void>;
  __hospitalitySqlite?: NodeDatabaseSync;
  __hospitalitySqlitePath?: string;
  __hospitalitySqliteTxQueue?: Promise<unknown>;
  __hospitalitySqliteInTx?: boolean;
  __hospitalitySqlitePostRollback?: Array<(db: DbClient) => Promise<void>>;
};

export function deferSqlitePostRollbackTask(task: (db: DbClient) => Promise<void>): boolean {
  if (!useSqlite() || !globalForDb.__hospitalitySqliteInTx) {
    return false;
  }
  const list = globalForDb.__hospitalitySqlitePostRollback ?? [];
  list.push(task);
  globalForDb.__hospitalitySqlitePostRollback = list;
  return true;
}

export function useSqlite(): boolean {
  loadDotEnvIfNeeded();
  if (isRestrictedPgRoleEnforced()) return false;
  if (process.env.HOSPITALITY_DB_PATH && process.env.HOSPITALITY_DB_PATH.trim() !== '') {
    return true;
  }
  return !process.env.DATABASE_URL || process.env.DATABASE_URL.trim() === '';
}

function ensureColumnSqlite(
  database: NodeDatabaseSync,
  tableName: string,
  columnName: string,
  columnDef: string
): void {
  const cols = database.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === columnName)) {
    database.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`);
  }
}

function ensureSchemaUpgradesSqlite(database: NodeDatabaseSync): void {
  ensureColumnSqlite(database, 'products', 'image_url', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'products', 'description', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'orders', 'payment_choice', "TEXT NOT NULL DEFAULT 'pay_at_business'");
  ensureColumnSqlite(database, 'orders', 'gateway_provider', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'orders', 'gateway_ref', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'orders', 'delivery_address', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'orders', 'delivery_fee', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'orders', 'fulfillment_stage', "TEXT NOT NULL DEFAULT 'pending'");
  ensureColumnSqlite(database, 'orders', 'customer_notes', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'business_profiles', 'supports_delivery', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumnSqlite(database, 'business_profiles', 'delivery_fee', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'reservations', 'payment_choice', "TEXT NOT NULL DEFAULT 'pay_at_business'");
  ensureColumnSqlite(database, 'reservations', 'gateway_ref', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'business_profiles', 'guest_registration_config_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumnSqlite(database, 'customers', 'city', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'customers', 'state_region', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'customers', 'country', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'customers', 'nationality', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'customers', 'gender', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'customers', 'privacy_consent_at', 'TEXT');
  ensureColumnSqlite(database, 'guest_registrations', 'id_expiry_status', "TEXT NOT NULL DEFAULT 'not_provided'");
  ensureColumnSqlite(database, 'guest_registrations', 'id_document_storage_provider', "TEXT NOT NULL DEFAULT 'local_encrypted'");
  ensureColumnSqlite(database, 'guest_registrations', 'id_purge_attempts', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'guest_registrations', 'id_purge_last_error', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'businesses', 'registration_stage', "TEXT NOT NULL DEFAULT 'completed'");
  ensureColumnSqlite(database, 'businesses', 'delivery_assignment_mode', "TEXT NOT NULL DEFAULT 'hybrid'");
  ensureColumnSqlite(database, 'businesses', 'allow_grouped_deliveries', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'businesses', 'delivery_fee_bearer', "TEXT NOT NULL DEFAULT 'customer'");
  ensureColumnSqlite(database, 'businesses', 'free_delivery_threshold', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'businesses', 'min_delivery_order_amount', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'businesses', 'max_delivery_distance_km', 'REAL NOT NULL DEFAULT 25');
  ensureColumnSqlite(database, 'businesses', 'allow_cash_on_delivery', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumnSqlite(database, 'businesses', 'allow_rider_decline', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumnSqlite(database, 'businesses', 'customer_notification_template_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumnSqlite(database, 'auth_rate_limit_buckets', 'expires_at_ms', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'auth_rate_limit_buckets', 'locked_until_ms', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'businesses', 'trial_eligible', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumnSqlite(database, 'businesses', 'trial_started_at', 'TEXT');
  ensureColumnSqlite(database, 'businesses', 'trial_ends_at', 'TEXT');
  ensureColumnSqlite(database, 'businesses', 'trial_consumed_at', 'TEXT');
  ensureColumnSqlite(database, 'businesses', 'trial_converted_at', 'TEXT');
  ensureColumnSqlite(database, 'businesses', 'trial_review_status', "TEXT NOT NULL DEFAULT 'none'");
  ensureColumnSqlite(database, 'businesses', 'trial_review_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'businesses', 'owner_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'businesses', 'owner_email_canonical', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'businesses', 'owner_phone_normalized', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'branches', 'email', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'branches', 'description', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'branches', 'operating_hours', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'branches', 'manager_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'branches', 'settings_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumnSqlite(database, 'branches', 'status', "TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'temporarily_closed', 'archived'))");
  ensureColumnSqlite(database, 'branches', 'closed_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'branches', 'closed_at', 'TEXT');
  ensureColumnSqlite(database, 'branches', 'reopened_at', 'TEXT');
  ensureColumnSqlite(database, 'branches', 'reopened_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'branches', 'archive_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'branches', 'archived_at', 'TEXT');
  ensureColumnSqlite(database, 'branches', 'archived_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'branches', 'closed_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'branches', 'updated_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'departments', 'status', "TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive', 'archived'))");
  ensureColumnSqlite(database, 'departments', 'archived_at', 'TEXT');
  ensureColumnSqlite(database, 'departments', 'archived_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'departments', 'updated_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'employees', 'job_title', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'employees', 'emergency_contact', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'employees', 'employment_type', "TEXT NOT NULL DEFAULT 'full_time'");
  ensureColumnSqlite(database, 'employees', 'base_salary', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'employees', 'pay_frequency', "TEXT NOT NULL DEFAULT 'monthly'");
  ensureColumnSqlite(database, 'employees', 'tax_rate_pct', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'employees', 'default_allowance', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'employees', 'default_deduction', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'users', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'users', 'password_changed_at', 'TEXT');
  ensureColumnSqlite(database, 'employees', 'delegated_branches_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumnSqlite(database, 'employees', 'permission_overrides_json', `TEXT NOT NULL DEFAULT '{"grants":[],"revokes":[]}'`);
  ensureColumnSqlite(database, 'employees', 'archived_at', 'TEXT');
  ensureColumnSqlite(database, 'employees', 'archived_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'employees', 'created_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'employees', 'activated_at', 'TEXT');
  ensureColumnSqlite(database, 'employees', 'updated_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'subscriptions', 'trial_duration_days', 'INTEGER NOT NULL DEFAULT 7');
  ensureColumnSqlite(database, 'subscriptions', 'trial_started_at', 'TEXT');
  ensureColumnSqlite(database, 'subscriptions', 'trial_ends_at', 'TEXT');
  ensureColumnSqlite(database, 'subscriptions', 'trial_converted_at', 'TEXT');
  ensureColumnSqlite(database, 'ownership_transfers', 'failed_attempts', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'expenses', 'maintenance_request_id', 'TEXT REFERENCES maintenance_requests(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'maintenance_requests', 'department_id', 'TEXT REFERENCES departments(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'maintenance_requests', 'asset_type', "TEXT NOT NULL DEFAULT 'general'");
  ensureColumnSqlite(database, 'maintenance_requests', 'equipment_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'maintenance_requests', 'urgency', "TEXT NOT NULL DEFAULT 'normal'");
  ensureColumnSqlite(database, 'maintenance_requests', 'approval_status', "TEXT NOT NULL DEFAULT 'pending_ceo_approval'");
  ensureColumnSqlite(database, 'maintenance_requests', 'estimated_cost', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'maintenance_requests', 'approved_budget', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'maintenance_requests', 'actual_cost_spent', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'maintenance_requests', 'vendor_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'maintenance_requests', 'quotation_ref', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'maintenance_requests', 'ceo_decision_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'maintenance_requests', 'ceo_decision_by_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'maintenance_requests', 'ceo_decision_at', 'TEXT');
  ensureColumnSqlite(database, 'maintenance_requests', 'ceo_comments', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'maintenance_requests', 'info_request_note', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'maintenance_requests', 'info_response_note', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'maintenance_requests', 'revised_budget_requested', 'REAL');
  ensureColumnSqlite(database, 'maintenance_requests', 'revised_budget_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'maintenance_requests', 'completion_notes', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'maintenance_requests', 'started_at', 'TEXT');
  ensureColumnSqlite(database, 'maintenance_requests', 'completed_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'sessions', 'last_active_at', 'TEXT');
  ensureColumnSqlite(database, 'sessions', 'absolute_expires_at', 'TEXT');
  ensureColumnSqlite(database, 'sessions', 'mfa_verified_at', 'TEXT');
  ensureColumnSqlite(database, 'sessions', 'portal_scope', "TEXT NOT NULL DEFAULT 'standard'");
  ensureColumnSqlite(database, 'businesses', 'admin_status_locked', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'businesses', 'admin_status_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'businesses', 'admin_status_updated_by', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'businesses', 'admin_status_updated_at', 'TEXT');
  ensureColumnSqlite(database, 'support_tickets', 'branch_id', 'TEXT REFERENCES branches(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'support_tickets', 'current_tier', "TEXT NOT NULL DEFAULT 'support_admin'");
  ensureColumnSqlite(database, 'support_tickets', 'team_super_admin_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'support_tickets', 'sla_due_at', 'TEXT');
  ensureColumnSqlite(database, 'support_tickets', 'escalated_at', 'TEXT');
  ensureColumnSqlite(database, 'support_tickets', 'resolved_at', 'TEXT');
  ensureColumnSqlite(database, 'support_tickets', 'resolved_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'support_tickets', 'severity', "TEXT NOT NULL DEFAULT 'medium'");
  ensureColumnSqlite(database, 'support_tickets', 'target_role_slug', "TEXT NOT NULL DEFAULT 'support_admin'");
  ensureColumnSqlite(database, 'support_tickets', 'sla_response_due_at', 'TEXT');
  ensureColumnSqlite(database, 'support_tickets', 'first_responded_at', 'TEXT');
  ensureColumnSqlite(database, 'support_tickets', 'sla_warning_notified_at', 'TEXT');
  ensureColumnSqlite(database, 'support_tickets', 'sla_breach_notified_at', 'TEXT');
  ensureColumnSqlite(database, 'support_tickets', 'reopened_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'support_tickets', 'last_reopened_at', 'TEXT');
  ensureColumnSqlite(database, 'support_tickets', 'closed_at', 'TEXT');
  ensureColumnSqlite(database, 'support_tickets', 'closed_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'support_tickets', 'incident_classification', "TEXT NOT NULL DEFAULT 'standard'");
  ensureColumnSqlite(database, 'support_tickets', 'is_emergency', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'support_tickets', 'bypass_subscription_restrictions', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'support_tickets', 'client_tx_id', 'TEXT');
  ensureColumnSqlite(database, 'support_ticket_attachments', 'business_id', 'TEXT REFERENCES businesses(id) ON DELETE CASCADE');
  ensureColumnSqlite(database, 'support_ticket_attachments', 'storage_provider', "TEXT NOT NULL DEFAULT 'local_encrypted'");
  ensureColumnSqlite(database, 'global_food_catalogue', 'brand', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'global_food_catalogue', 'barcode', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'global_food_catalogue', 'sku', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'global_food_catalogue', 'size_label', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'global_food_catalogue', 'bottle_volume_ml', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'global_food_catalogue', 'serving_size_ml', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'global_food_catalogue', 'available_sizes_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumnSqlite(database, 'global_food_catalogue', 'is_fractional', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'global_food_catalogue', 'abv', 'REAL NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'room_categories', 'bed_type', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'rooms', 'room_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'rooms', 'bed_type', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'rooms', 'max_occupancy', 'INTEGER NOT NULL DEFAULT 2');
  ensureColumnSqlite(database, 'rooms', 'facilities_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumnSqlite(database, 'rooms', 'primary_image_url', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'tables', 'department_id', 'TEXT REFERENCES departments(id) ON DELETE SET NULL');

  // Upgrade legacy email_otp_codes CHECK constraint safely to include MFA purposes
  const otpTableMeta = database
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'email_otp_codes'`)
    .get() as { sql?: string } | undefined;
  if (otpTableMeta?.sql && !otpTableMeta.sql.includes("'login_mfa'")) {
    const beforeOtpCnt = Number(
      ((database.prepare(`SELECT COUNT(*) AS cnt FROM email_otp_codes`).get() as { cnt?: number })?.cnt) ?? 0
    );
    database.exec('PRAGMA foreign_keys = OFF;');
    try {
      database.exec('BEGIN IMMEDIATE;');
      database.exec(`
        CREATE TABLE email_otp_codes_025_rebuild (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          email TEXT NOT NULL,
          purpose TEXT NOT NULL CHECK(purpose IN ('verify_email', 'reset_password', 'login_mfa', 'sensitive_action_mfa', 'mfa_recovery')),
          code_hash TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          last_sent_at TEXT NOT NULL DEFAULT (datetime('now')),
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO email_otp_codes_025_rebuild (id, user_id, email, purpose, code_hash, attempts, max_attempts, expires_at, consumed_at, last_sent_at, created_at)
        SELECT id, user_id, email, purpose, code_hash, attempts, max_attempts, expires_at, consumed_at, last_sent_at, created_at FROM email_otp_codes;
      `);
      const afterOtpCnt = Number(
        ((database.prepare(`SELECT COUNT(*) AS cnt FROM email_otp_codes_025_rebuild`).get() as { cnt?: number })?.cnt) ?? 0
      );
      if (afterOtpCnt !== beforeOtpCnt) {
        throw new Error(`email_otp_codes rebuild row count mismatch (${afterOtpCnt} vs ${beforeOtpCnt})`);
      }
      database.exec(`
        DROP TABLE email_otp_codes;
        ALTER TABLE email_otp_codes_025_rebuild RENAME TO email_otp_codes;
        CREATE INDEX IF NOT EXISTS idx_email_otp_lookup ON email_otp_codes(email, purpose, created_at);
        CREATE INDEX IF NOT EXISTS idx_email_otp_user ON email_otp_codes(user_id, purpose, created_at);
        COMMIT;
      `);
    } catch (err) {
      try {
        database.exec('ROLLBACK;');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      database.exec('PRAGMA foreign_keys = ON;');
    }
  }

  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_maintenance_biz_approval ON maintenance_requests(business_id, approval_status, urgency, created_at);
    CREATE INDEX IF NOT EXISTS idx_maintenance_biz_branch ON maintenance_requests(business_id, branch_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_expenses_mnt_req ON expenses(business_id, maintenance_request_id);
  `);

  // Safely upgrade legacy SQLite employees table so 'archived' status and ON DELETE RESTRICT apply without losing rows or child records.
  const empTableMeta = database
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'employees'`)
    .get() as { sql?: string } | undefined;
  if (empTableMeta?.sql && !empTableMeta.sql.includes("'archived'")) {
    const existingCols = new Set(
      (database.prepare(`PRAGMA table_info(employees)`).all() as Array<{ name: string }>).map((c) => c.name)
    );
    const canonicalEmployeeCols = new Set([
      'id',
      'user_id',
      'business_id',
      'branch_id',
      'department_id',
      'role',
      'employee_code',
      'permissions_json',
      'job_title',
      'emergency_contact',
      'employment_type',
      'base_salary',
      'pay_frequency',
      'tax_rate_pct',
      'default_allowance',
      'default_deduction',
      'delegated_branches_json',
      'permission_overrides_json',
      'archived_at',
      'archived_by_user_id',
      'created_by_user_id',
      'activated_at',
      'status',
      'hired_at',
      'updated_at',
    ]);
    const unknownColumns = [...existingCols].filter((col) => !canonicalEmployeeCols.has(col));
    if (unknownColumns.length > 0) {
      throw new Error(
        `SQLite employees rebuild aborted safely: unrecognized column(s) [${unknownColumns.join(', ')}] cannot be guaranteed to preserve.`
      );
    }

    const colExpr = (col: string, fallbackSql: string) => (existingCols.has(col) ? col : `${fallbackSql} AS ${col}`);
    const preEmpRows = database
      .prepare(
        `SELECT id,
                COALESCE(base_salary, 0) AS base_salary,
                COALESCE(tax_rate_pct, 0) AS tax_rate_pct,
                COALESCE(emergency_contact, '') AS emergency_contact,
                COALESCE(pay_frequency, 'monthly') AS pay_frequency,
                COALESCE(default_allowance, 0) AS default_allowance,
                COALESCE(default_deduction, 0) AS default_deduction
         FROM employees`
      )
      .all() as Array<{
        id: string;
        base_salary: number;
        tax_rate_pct: number;
        emergency_contact: string;
        pay_frequency: string;
        default_allowance: number;
        default_deduction: number;
      }>;
    const preEmpMap = new Map(preEmpRows.map((row) => [row.id, row]));
    const preEmpCount = preEmpRows.length;

    const childTables = [
      'employee_attendance',
      'employee_shift_schedules',
      'employee_leave_requests',
      'employee_disciplinary_records',
      'payroll_items',
    ].filter((tbl) =>
      Boolean(database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tbl))
    );
    const preChildCounts = new Map<string, number>();
    for (const tbl of childTables) {
      const cnt = Number(
        ((database.prepare(`SELECT COUNT(*) AS cnt FROM "${tbl}"`).get() as { cnt?: number })?.cnt) || 0
      );
      preChildCounts.set(tbl, cnt);
    }

    const preservedObjects = (
      database
        .prepare(
          `SELECT type, name, sql FROM sqlite_master
           WHERE tbl_name = 'employees' AND type IN ('index', 'trigger') AND sql IS NOT NULL`
        )
        .all() as Array<{ type: string; name: string; sql: string }>
    );

    database.exec('PRAGMA foreign_keys = OFF;');
    database.exec('BEGIN IMMEDIATE;');
    try {
      database.exec(`
        CREATE TABLE employees_phase_a_rebuild (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
          business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
          branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
          department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
          role TEXT NOT NULL,
          employee_code TEXT NOT NULL,
          permissions_json TEXT NOT NULL DEFAULT '[]',
          job_title TEXT NOT NULL DEFAULT '',
          emergency_contact TEXT NOT NULL DEFAULT '',
          employment_type TEXT NOT NULL DEFAULT 'full_time',
          base_salary REAL NOT NULL DEFAULT 0,
          pay_frequency TEXT NOT NULL DEFAULT 'monthly',
          tax_rate_pct REAL NOT NULL DEFAULT 0,
          default_allowance REAL NOT NULL DEFAULT 0,
          default_deduction REAL NOT NULL DEFAULT 0,
          delegated_branches_json TEXT NOT NULL DEFAULT '[]',
          permission_overrides_json TEXT NOT NULL DEFAULT '{"grants":[],"revokes":[]}',
          archived_at TEXT,
          archived_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          activated_at TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended', 'terminated', 'archived')),
          hired_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(business_id, employee_code)
        );
      `);

      database.exec(`
        INSERT INTO employees_phase_a_rebuild (
          id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json,
          job_title, emergency_contact, employment_type, base_salary, pay_frequency, tax_rate_pct,
          default_allowance, default_deduction, delegated_branches_json, permission_overrides_json,
          archived_at, archived_by_user_id, created_by_user_id, activated_at, status, hired_at, updated_at
        )
        SELECT
          ${colExpr('id', "''")},
          ${colExpr('user_id', "''")},
          ${colExpr('business_id', "''")},
          ${colExpr('branch_id', "''")},
          ${colExpr('department_id', 'NULL')},
          ${colExpr('role', "'waiter'")},
          ${colExpr('employee_code', "''")},
          ${colExpr('permissions_json', "'[]'")},
          ${colExpr('job_title', "''")},
          ${colExpr('emergency_contact', "''")},
          ${colExpr('employment_type', "'full_time'")},
          ${colExpr('base_salary', '0')},
          ${colExpr('pay_frequency', "'monthly'")},
          ${colExpr('tax_rate_pct', '0')},
          ${colExpr('default_allowance', '0')},
          ${colExpr('default_deduction', '0')},
          ${colExpr('delegated_branches_json', "'[]'")},
          ${colExpr('permission_overrides_json', `'{"grants":[],"revokes":[]}'`)},
          ${colExpr('archived_at', 'NULL')},
          ${colExpr('archived_by_user_id', 'NULL')},
          ${colExpr('created_by_user_id', 'NULL')},
          ${colExpr('activated_at', 'NULL')},
          ${colExpr('status', "'active'")},
          ${colExpr('hired_at', "datetime('now')")},
          ${colExpr('updated_at', "datetime('now')")}
        FROM employees;
      `);

      const copiedEmpCount = Number(
        ((database.prepare(`SELECT COUNT(*) AS cnt FROM employees_phase_a_rebuild`).get() as { cnt?: number })?.cnt) || 0
      );
      if (copiedEmpCount !== preEmpCount) {
        throw new Error(`SQLite employees rebuild row count mismatch (${copiedEmpCount} !== ${preEmpCount}); aborting.`);
      }

      database.exec('DROP TABLE employees;');
      database.exec('ALTER TABLE employees_phase_a_rebuild RENAME TO employees;');

      for (const obj of preservedObjects) {
        database.exec(obj.sql);
      }

      const postEmpRows = database
        .prepare(
          `SELECT id, base_salary, tax_rate_pct, emergency_contact, pay_frequency, default_allowance, default_deduction
           FROM employees`
        )
        .all() as Array<{
          id: string;
          base_salary: number;
          tax_rate_pct: number;
          emergency_contact: string;
          pay_frequency: string;
          default_allowance: number;
          default_deduction: number;
        }>;
      if (postEmpRows.length !== preEmpCount) {
        throw new Error(`SQLite employees post-rename row count mismatch (${postEmpRows.length} !== ${preEmpCount}); aborting.`);
      }
      for (const post of postEmpRows) {
        const pre = preEmpMap.get(post.id);
        if (
          !pre ||
          Number(post.base_salary) !== Number(pre.base_salary) ||
          Number(post.tax_rate_pct) !== Number(pre.tax_rate_pct) ||
          String(post.emergency_contact) !== String(pre.emergency_contact) ||
          String(post.pay_frequency) !== String(pre.pay_frequency) ||
          Number(post.default_allowance) !== Number(pre.default_allowance) ||
          Number(post.default_deduction) !== Number(pre.default_deduction)
        ) {
          throw new Error(`SQLite employees rebuild data preservation verification failed for ${post.id}; aborting.`);
        }
      }

      for (const tbl of childTables) {
        const postCnt = Number(
          ((database.prepare(`SELECT COUNT(*) AS cnt FROM "${tbl}"`).get() as { cnt?: number })?.cnt) || 0
        );
        if (postCnt !== preChildCounts.get(tbl)) {
          throw new Error(`SQLite dependent table ${tbl} row count changed during employees rebuild; aborting.`);
        }
        const fkViolations = database.prepare(`PRAGMA foreign_key_check("${tbl}")`).all();
        if (fkViolations.length > 0) {
          throw new Error(`SQLite foreign key integrity check failed on ${tbl} after employees rebuild.`);
        }
      }
      const empFkViolations = database.prepare('PRAGMA foreign_key_check(employees)').all();
      if (empFkViolations.length > 0) {
        throw new Error('SQLite foreign key integrity check failed on employees after rebuild.');
      }

      database.exec('COMMIT;');
    } catch (err) {
      try {
        database.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure if no active transaction
      }
      throw err;
    } finally {
      database.exec('PRAGMA foreign_keys = ON;');
    }
  }

  database.exec(
    `CREATE INDEX IF NOT EXISTS idx_employees_created_by_user ON employees(business_id, created_by_user_id) WHERE created_by_user_id IS NOT NULL;`
  );

  // Backfill owner_user_id on existing SQLite businesses only when an unambiguous single CEO exists.
  database.exec(`
    UPDATE businesses
    SET owner_user_id = (
      SELECT e.user_id
      FROM employees e
      JOIN users u ON u.id = e.user_id
      WHERE e.business_id = businesses.id AND e.role = 'ceo' AND u.portal_type = 'ceo'
      LIMIT 1
    )
    WHERE owner_user_id IS NULL
      AND (
        SELECT COUNT(*)
        FROM employees e
        LEFT JOIN users u ON u.id = e.user_id
        WHERE e.business_id = businesses.id AND (e.role = 'ceo' OR u.portal_type = 'ceo')
      ) = 1
      AND (
        SELECT COUNT(*)
        FROM employees e
        JOIN users u ON u.id = e.user_id
        WHERE e.business_id = businesses.id AND e.role = 'ceo' AND u.portal_type = 'ceo'
      ) = 1;
    UPDATE branches
    SET status = CASE WHEN is_active = 1 THEN 'active' ELSE 'temporarily_closed' END
    WHERE is_active = 0 AND status = 'active';
    UPDATE departments
    SET status = CASE WHEN is_active = 1 THEN 'active' ELSE 'inactive' END
    WHERE is_active = 0 AND status = 'active';
  `);

  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_businesses_owner_user ON businesses(owner_user_id) WHERE owner_user_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_branches_biz_active_count ON branches(business_id) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_branches_biz_occupied_slots ON branches(business_id) WHERE status IN ('active', 'temporarily_closed');
    CREATE INDEX IF NOT EXISTS idx_branches_manager_user ON branches(manager_user_id) WHERE manager_user_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_departments_biz_active ON departments(business_id, branch_id) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_employees_biz_status_role ON employees(business_id, status, role) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_employee_invitations_biz ON employee_invitations(business_id, status, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_invitations_active_email ON employee_invitations(business_id, LOWER(email)) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS idx_ownership_transfers_biz ON ownership_transfers(business_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ownership_transfers_pending ON ownership_transfers(business_id) WHERE status = 'pending_acceptance';
    CREATE INDEX IF NOT EXISTS idx_security_logs_biz_branch ON security_logs(business_id, branch_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_biz_action_created ON audit_logs(business_id, action, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_active_root_admin ON users(platform_role) WHERE portal_type = 'platform_admin' AND platform_role = 'root_admin' AND is_active = 1;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_root_admin_lock ON users(platform_role) WHERE portal_type = 'platform_admin' AND platform_role = 'root_admin';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_roles_single_root ON platform_roles(hierarchy_level) WHERE hierarchy_level = 1;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_roles_single_super_rank ON platform_roles(hierarchy_level) WHERE hierarchy_level = 2;
    CREATE INDEX IF NOT EXISTS idx_platform_roles_level_active ON platform_roles(hierarchy_level, is_active);
    CREATE INDEX IF NOT EXISTS idx_platform_staff_role ON platform_staff_profiles(role_id, account_status);
    CREATE INDEX IF NOT EXISTS idx_platform_staff_super_admin ON platform_staff_profiles(managing_super_admin_id, account_status);
    CREATE INDEX IF NOT EXISTS idx_platform_staff_supervisor ON platform_staff_profiles(supervisor_user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_staff_invites_active_email ON platform_staff_invitations(LOWER(email)) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS idx_platform_staff_invites_status ON platform_staff_invitations(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_platform_team_transfers_staff ON platform_staff_team_transfers(staff_user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_support_tickets_tier_assigned ON support_tickets(current_tier, assigned_to_user_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ticket_escalations_ticket ON support_ticket_escalations(ticket_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ticket_internal_notes_ticket ON support_ticket_internal_notes(ticket_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_ticket_attachments_ticket ON support_ticket_attachments(ticket_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_ticket_attachments_biz ON support_ticket_attachments(business_id, ticket_id);
    CREATE INDEX IF NOT EXISTS idx_support_tickets_sla ON support_tickets(status, sla_due_at, sla_response_due_at);
    CREATE INDEX IF NOT EXISTS idx_support_tickets_role_route ON support_tickets(target_role_slug, status, updated_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_support_tickets_user_client_tx ON support_tickets(user_id, client_tx_id) WHERE client_tx_id IS NOT NULL AND client_tx_id != '';
    CREATE INDEX IF NOT EXISTS idx_ticket_events_ticket_created ON support_ticket_events(ticket_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_ticket_events_biz_vis ON support_ticket_events(business_id, visibility, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_compliance_cases_biz ON business_compliance_cases(business_id, status, created_at DESC);

    CREATE TRIGGER IF NOT EXISTS trg_support_ticket_events_no_update
      BEFORE UPDATE ON support_ticket_events
    BEGIN
      SELECT RAISE(ABORT, 'Support ticket event history is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_support_ticket_events_no_delete
      BEFORE DELETE ON support_ticket_events
    BEGIN
      SELECT RAISE(ABORT, 'Support ticket event history is immutable');
    END;

    INSERT OR IGNORE INTO support_sla_policies (id, category, severity, first_response_minutes, resolution_minutes, warning_threshold_pct, is_active)
    VALUES
      ('sla_def_low', 'default', 'low', 480, 2880, 75, 1),
      ('sla_def_med', 'default', 'medium', 240, 1440, 75, 1),
      ('sla_def_high', 'default', 'high', 60, 480, 75, 1),
      ('sla_def_crit', 'default', 'critical', 15, 240, 75, 1),
      ('sla_sec_high', 'security', 'high', 15, 120, 75, 1),
      ('sla_sec_crit', 'security', 'critical', 10, 60, 75, 1),
      ('sla_frd_high', 'fraud', 'high', 15, 120, 75, 1),
      ('sla_frd_crit', 'fraud', 'critical', 10, 60, 75, 1),
      ('sla_bil_high', 'billing', 'high', 45, 360, 75, 1),
      ('sla_tech_crit', 'technical', 'critical', 15, 180, 75, 1);
    CREATE INDEX IF NOT EXISTS idx_support_access_active ON support_access_grants(staff_user_id, business_id, status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_business_deletion_requests_biz ON business_deletion_requests(business_id, status, created_at DESC);
  `);

  // Stage 4 SQLite schema parity upgrades
  ensureColumnSqlite(database, 'businesses', 'verification_submitted_at', 'TEXT');
  ensureColumnSqlite(database, 'businesses', 'verification_reviewed_at', 'TEXT');
  ensureColumnSqlite(database, 'businesses', 'verification_reviewed_by', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'businesses', 'verification_rejection_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'businesses', 'verification_notes', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'businesses', 'verification_checklist_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumnSqlite(database, 'business_profiles', 'registered_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'business_profiles', 'trading_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'business_profiles', 'registration_number', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'business_profiles', 'authorized_representatives_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumnSqlite(database, 'subscription_plans', 'billing_interval', "TEXT NOT NULL DEFAULT 'annual'");
  ensureColumnSqlite(database, 'subscription_plans', 'trial_duration_days', 'INTEGER NOT NULL DEFAULT 7');
  ensureColumnSqlite(database, 'subscription_plans', 'max_storage_mb', 'INTEGER NOT NULL DEFAULT 2048');
  ensureColumnSqlite(database, 'subscription_plans', 'restricted_modules_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumnSqlite(database, 'subscription_plans', 'upgrade_policy', "TEXT NOT NULL DEFAULT 'immediate_prorated'");
  ensureColumnSqlite(database, 'subscription_plans', 'downgrade_policy', "TEXT NOT NULL DEFAULT 'end_of_cycle'");
  ensureColumnSqlite(database, 'subscriptions', 'billing_interval', "TEXT NOT NULL DEFAULT 'annual'");
  ensureColumnSqlite(database, 'licences', 'revoked_at', 'TEXT');
  ensureColumnSqlite(database, 'licences', 'revoked_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'licences', 'revocation_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'licences', 'renewal_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'licences', 'last_validated_at', 'TEXT');
  ensureColumnSqlite(database, 'platform_subscription_ledger', 'subscription_id', 'TEXT REFERENCES subscriptions(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'platform_subscription_ledger', 'invoice_id', 'TEXT REFERENCES subscription_invoices(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'platform_subscription_ledger', 'payment_id', 'TEXT REFERENCES subscription_payments(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'platform_subscription_ledger', 'provider', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'platform_subscription_ledger', 'entry_type', "TEXT NOT NULL DEFAULT 'charge'");
  ensureColumnSqlite(database, 'platform_subscription_ledger', 'reconciliation_status', "TEXT NOT NULL DEFAULT 'unreconciled'");
  ensureColumnSqlite(database, 'platform_subscription_ledger', 'reconciled_at', 'TEXT');
  ensureColumnSqlite(database, 'platform_subscription_ledger', 'reconciled_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');
  ensureColumnSqlite(database, 'platform_subscription_ledger', 'notes', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'platform_subscription_ledger', 'refund_ref', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'payment_webhook_events', 'event_type', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'payment_webhook_events', 'provider_event_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'payment_webhook_events', 'signature_valid', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumnSqlite(database, 'payment_webhook_events', 'error_message', "TEXT NOT NULL DEFAULT ''");
  ensureColumnSqlite(database, 'payment_webhook_events', 'retry_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnSqlite(database, 'payment_webhook_events', 'replayed_at', 'TEXT');
  ensureColumnSqlite(database, 'payment_webhook_events', 'replayed_by_user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL');

  database.exec(`
    CREATE TABLE IF NOT EXISTS business_verification_documents (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      document_type TEXT NOT NULL CHECK(document_type IN ('cac_certificate', 'tin_certificate', 'director_id', 'address_proof', 'operating_licence', 'other')),
      document_title TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      file_size_bytes INTEGER NOT NULL DEFAULT 0,
      storage_provider TEXT NOT NULL DEFAULT 'local_encrypted',
      storage_key TEXT NOT NULL,
      sha256_digest TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted', 'under_review', 'approved', 'rejected', 'info_requested')),
      reviewer_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      reviewer_notes TEXT NOT NULL DEFAULT '',
      uploaded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      reviewed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_biz_verif_docs_biz ON business_verification_documents(business_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS business_verification_history (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      previous_status TEXT NOT NULL,
      new_status TEXT NOT NULL,
      action TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      checklist_json TEXT NOT NULL DEFAULT '{}',
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_biz_verif_hist_biz ON business_verification_history(business_id, created_at DESC);

    CREATE TRIGGER IF NOT EXISTS trg_biz_verif_hist_no_update
      BEFORE UPDATE ON business_verification_history
    BEGIN
      SELECT RAISE(ABORT, 'Business verification history is immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_biz_verif_hist_no_delete
      BEFORE DELETE ON business_verification_history
    BEGIN
      SELECT RAISE(ABORT, 'Business verification history is immutable');
    END;

    CREATE TABLE IF NOT EXISTS subscription_refund_requests (
      id TEXT PRIMARY KEY,
      refund_ref TEXT NOT NULL UNIQUE,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
      invoice_id TEXT NOT NULL REFERENCES subscription_invoices(id) ON DELETE CASCADE,
      payment_id TEXT NOT NULL REFERENCES subscription_payments(id) ON DELETE CASCADE,
      requested_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      requested_by_name TEXT NOT NULL DEFAULT '',
      reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      reviewed_by_name TEXT NOT NULL DEFAULT '',
      refund_amount REAL NOT NULL CHECK(refund_amount > 0),
      currency TEXT NOT NULL DEFAULT 'NGN',
      reason TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT '',
      provider_refund_ref TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending_review' CHECK(status IN ('pending_review', 'approved', 'processing', 'completed', 'rejected', 'failed')),
      provider_response_json TEXT NOT NULL DEFAULT '{}',
      revoke_licence INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      reviewed_at TEXT,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sub_refund_requests_biz ON subscription_refund_requests(business_id, status, created_at DESC);

    CREATE TRIGGER IF NOT EXISTS trg_platform_ledger_no_delete
      BEFORE DELETE ON platform_subscription_ledger
    BEGIN
      SELECT RAISE(ABORT, 'Platform subscription ledger entries cannot be deleted');
    END;

    CREATE TABLE IF NOT EXISTS gnv_reconciliation_records (
      id TEXT PRIMARY KEY,
      reconciliation_ref TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL DEFAULT 'platform_subscription',
      business_id TEXT REFERENCES businesses(id) ON DELETE SET NULL,
      invoice_id TEXT REFERENCES subscription_invoices(id) ON DELETE SET NULL,
      payment_id TEXT REFERENCES subscription_payments(id) ON DELETE SET NULL,
      webhook_event_id TEXT REFERENCES payment_webhook_events(id) ON DELETE SET NULL,
      provider TEXT NOT NULL DEFAULT '',
      provider_ref TEXT NOT NULL DEFAULT '',
      expected_amount REAL NOT NULL DEFAULT 0,
      confirmed_amount REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'NGN',
      discrepancy_type TEXT NOT NULL CHECK(discrepancy_type IN ('matched', 'missing_internal', 'missing_provider', 'amount_mismatch', 'duplicate_webhook', 'status_mismatch', 'manual_adjustment')),
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'resolved', 'ignored')),
      resolution_notes TEXT NOT NULL DEFAULT '',
      reconciled_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      reconciled_by_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_gnv_recon_status ON gnv_reconciliation_records(status, discrepancy_type, created_at DESC);

    CREATE TABLE IF NOT EXISTS platform_health_snapshots (
      id TEXT PRIMARY KEY,
      verdict TEXT NOT NULL CHECK(verdict IN ('healthy', 'degraded', 'critical')),
      db_latency_ms INTEGER NOT NULL DEFAULT 0,
      db_ok INTEGER NOT NULL DEFAULT 1,
      storage_ok INTEGER NOT NULL DEFAULT 1,
      email_queue_failed INTEGER NOT NULL DEFAULT 0,
      webhook_failed_24h INTEGER NOT NULL DEFAULT 0,
      cron_overdue INTEGER NOT NULL DEFAULT 0,
      details_json TEXT NOT NULL DEFAULT '{}',
      recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_platform_health_snap_created ON platform_health_snapshots(created_at DESC);

    CREATE TABLE IF NOT EXISTS platform_incidents (
      id TEXT PRIMARY KEY,
      incident_ref TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL CHECK(category IN ('database', 'storage', 'email', 'webhook', 'cron', 'security', 'auth', 'api', 'billing')),
      severity TEXT NOT NULL DEFAULT 'sev3_medium' CHECK(severity IN ('sev4_low', 'sev3_medium', 'sev2_high', 'sev1_critical')),
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      affected_subsystems_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'investigating', 'identified', 'monitoring', 'resolved')),
      assigned_team TEXT NOT NULL DEFAULT 'technical_support',
      assigned_to_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      opened_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      resolved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      resolution_summary TEXT NOT NULL DEFAULT '',
      detected_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_platform_incidents_status ON platform_incidents(status, severity, detected_at DESC);

    CREATE TABLE IF NOT EXISTS platform_incident_events (
      id TEXT PRIMARY KEY,
      incident_id TEXT NOT NULL REFERENCES platform_incidents(id) ON DELETE RESTRICT,
      event_type TEXT NOT NULL,
      summary TEXT NOT NULL,
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_platform_incident_events_inc ON platform_incident_events(incident_id, created_at ASC);

    CREATE TRIGGER IF NOT EXISTS trg_platform_incident_events_no_update
      BEFORE UPDATE ON platform_incident_events
    BEGIN
      SELECT RAISE(ABORT, 'Platform incident timeline is immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_platform_incident_events_no_delete
      BEFORE DELETE ON platform_incident_events
    BEGIN
      SELECT RAISE(ABORT, 'Platform incident timeline is immutable');
    END;

    CREATE TABLE IF NOT EXISTS platform_alerts (
      id TEXT PRIMARY KEY,
      alert_ref TEXT NOT NULL UNIQUE,
      alert_domain TEXT NOT NULL CHECK(alert_domain IN ('security', 'operational')),
      alert_type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'medium' CHECK(severity IN ('low', 'medium', 'high', 'critical')),
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      source_entity_type TEXT NOT NULL DEFAULT '',
      source_entity_id TEXT NOT NULL DEFAULT '',
      business_id TEXT REFERENCES businesses(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'acknowledged', 'resolved', 'dismissed')),
      acknowledged_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      resolved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      resolution_notes TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      detected_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_platform_alerts_status ON platform_alerts(alert_domain, status, severity, detected_at DESC);

    UPDATE platform_roles SET permissions_json = '["business.view","business.verify","business.restrict","business.suspend","business.activate","business.archive","business.delete.request","business.delete.approve","business.support_access","subscription.view","subscription.manage","billing.view","billing.manage","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","support.kb.manage","staff.view","staff.invite","staff.manage","staff.transfer","staff.sessions.revoke","admin.create","admin.manage","roles.manage","audit.view","fraud.flag","fraud.investigate","platform.settings.manage","platform.health.view","platform.emails.view","platform.emails.manage","analytics.view","finance.reconcile","monitoring.manage","compliance.manage","root.override"]', updated_at = datetime('now') WHERE id = 'role_root_admin' AND is_system = 1;
    UPDATE platform_roles SET permissions_json = '["business.view","business.verify","business.restrict","business.suspend","business.activate","business.archive","business.delete.request","business.support_access","subscription.view","subscription.manage","billing.view","billing.manage","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","support.kb.manage","staff.view","staff.invite","staff.manage","staff.sessions.revoke","roles.manage","audit.view","fraud.flag","fraud.investigate","platform.settings.manage","platform.health.view","platform.emails.view","platform.emails.manage","analytics.view","finance.reconcile","monitoring.manage","compliance.manage"]', updated_at = datetime('now') WHERE id = 'role_super_admin' AND is_system = 1;
    UPDATE platform_roles SET permissions_json = '["business.view","business.verify","business.support_access","compliance.manage","analytics.view","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate"]', updated_at = datetime('now') WHERE id = 'role_operations_admin' AND is_system = 1;
    UPDATE platform_roles SET permissions_json = '["business.view","subscription.view","billing.view","finance.reconcile","analytics.view","support.ticket.view","support.ticket.resolve","support.ticket.escalate"]', updated_at = datetime('now') WHERE id = 'role_billing_admin' AND is_system = 1;
    UPDATE platform_roles SET permissions_json = '["business.view","business.support_access","support.ticket.view","support.ticket.assign","support.ticket.resolve","support.ticket.escalate","platform.health.view","monitoring.manage"]', updated_at = datetime('now') WHERE id = 'role_technical_support' AND is_system = 1;
  `);

  database.exec(`
    INSERT OR IGNORE INTO platform_staff_profiles (
      id, user_id, role_id, department, job_title,
      account_status, employment_status, invitation_status,
      mfa_enforced, activated_at, created_at, updated_at
    )
    SELECT
      'pstf_' || lower(hex(randomblob(8))),
      u.id,
      CASE
        WHEN u.platform_role = 'root_admin' THEN 'role_root_admin'
        WHEN u.platform_role = 'super_admin' THEN 'role_super_admin'
        WHEN u.platform_role = 'operations_admin' THEN 'role_operations_admin'
        WHEN u.platform_role = 'billing_admin' THEN 'role_billing_admin'
        WHEN u.platform_role = 'technical_support' THEN 'role_technical_support'
        ELSE 'role_support_admin'
      END,
      CASE
        WHEN u.platform_role = 'super_admin' THEN 'Executive Operations'
        WHEN u.platform_role = 'billing_admin' THEN 'Billing & Subscriptions'
        WHEN u.platform_role = 'operations_admin' THEN 'Onboarding & Verification'
        WHEN u.platform_role = 'technical_support' THEN 'Technical Engineering Support'
        ELSE 'Customer & Business Support'
      END,
      CASE
        WHEN u.platform_role = 'super_admin' THEN 'Platform Super Admin'
        WHEN u.platform_role = 'root_admin' THEN 'Root Admin'
        ELSE 'Support Admin'
      END,
      CASE WHEN u.is_active = 1 THEN 'active' ELSE 'deactivated' END,
      CASE WHEN u.is_active = 1 THEN 'active' ELSE 'terminated' END,
      'accepted',
      1,
      u.created_at,
      datetime('now'),
      datetime('now')
    FROM users u
    WHERE u.portal_type = 'platform_admin'
      AND NOT EXISTS (SELECT 1 FROM platform_staff_profiles p WHERE p.user_id = u.id);

    CREATE TRIGGER IF NOT EXISTS trg_businesses_status_insert_check
    BEFORE INSERT ON businesses
    WHEN NEW.status NOT IN ('active', 'restricted', 'suspended', 'deactivated', 'archived')
    BEGIN
      SELECT RAISE(ABORT, 'Invalid business status');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_businesses_status_update_check
    BEFORE UPDATE OF status ON businesses
    WHEN NEW.status NOT IN ('active', 'restricted', 'suspended', 'deactivated', 'archived')
    BEGIN
      SELECT RAISE(ABORT, 'Invalid business status');
    END;
  `);

  database.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_audit_logs_prevent_update
    BEFORE UPDATE ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'Audit logs are immutable and cannot be modified.');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_audit_logs_prevent_delete
    BEFORE DELETE ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'Audit logs are immutable and cannot be deleted.');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_branches_sync_status_on_insert
    AFTER INSERT ON branches
    WHEN (NEW.is_active = 0 AND NEW.status = 'active') OR (NEW.status != 'active' AND NEW.is_active = 1)
    BEGIN
      UPDATE branches
      SET status = CASE WHEN NEW.is_active = 0 AND NEW.status = 'active' THEN 'temporarily_closed' ELSE NEW.status END,
          is_active = CASE WHEN (CASE WHEN NEW.is_active = 0 AND NEW.status = 'active' THEN 'temporarily_closed' ELSE NEW.status END) = 'active' THEN 1 ELSE 0 END
      WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_branches_sync_status_on_status_update
    AFTER UPDATE OF status ON branches
    WHEN NEW.is_active != CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END
    BEGIN
      UPDATE branches
      SET is_active = CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END,
          updated_at = datetime('now')
      WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_branches_sync_status_on_active_update
    AFTER UPDATE OF is_active ON branches
    WHEN (NEW.is_active = 1 AND NEW.status != 'active') OR (NEW.is_active = 0 AND NEW.status = 'active')
    BEGIN
      UPDATE branches
      SET status = CASE WHEN NEW.is_active = 1 THEN 'active' ELSE 'temporarily_closed' END,
          updated_at = datetime('now')
      WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_departments_sync_status_on_insert
    AFTER INSERT ON departments
    WHEN (NEW.is_active = 0 AND NEW.status = 'active') OR (NEW.status != 'active' AND NEW.is_active = 1)
    BEGIN
      UPDATE departments
      SET status = CASE WHEN NEW.is_active = 0 AND NEW.status = 'active' THEN 'inactive' ELSE NEW.status END,
          is_active = CASE WHEN (CASE WHEN NEW.is_active = 0 AND NEW.status = 'active' THEN 'inactive' ELSE NEW.status END) = 'active' THEN 1 ELSE 0 END
      WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_departments_sync_status_on_status_update
    AFTER UPDATE OF status ON departments
    WHEN NEW.is_active != CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END
    BEGIN
      UPDATE departments
      SET is_active = CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END,
          updated_at = datetime('now')
      WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_departments_sync_status_on_active_update
    AFTER UPDATE OF is_active ON departments
    WHEN (NEW.is_active = 1 AND NEW.status != 'active') OR (NEW.is_active = 0 AND NEW.status = 'active')
    BEGIN
      UPDATE departments
      SET status = CASE WHEN NEW.is_active = 1 THEN 'active' ELSE 'inactive' END,
          updated_at = datetime('now')
      WHERE id = NEW.id;
    END;
    CREATE TABLE IF NOT EXISTS trial_claims (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE,
      owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      owner_email_canonical TEXT NOT NULL DEFAULT '',
      owner_phone_normalized TEXT NOT NULL DEFAULT '',
      business_fingerprint TEXT NOT NULL DEFAULT '',
      review_status TEXT NOT NULL DEFAULT 'clear' CHECK(review_status IN ('clear', 'flagged_duplicate', 'approved', 'rejected')),
      review_notes TEXT NOT NULL DEFAULT '',
      claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
      reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_trial_claims_email ON trial_claims(owner_email_canonical);
    CREATE INDEX IF NOT EXISTS idx_trial_claims_phone ON trial_claims(owner_phone_normalized);
    CREATE INDEX IF NOT EXISTS idx_trial_claims_fp ON trial_claims(business_fingerprint);
    CREATE INDEX IF NOT EXISTS idx_businesses_trial_review ON businesses(trial_review_status, trial_ends_at);
    CREATE INDEX IF NOT EXISTS idx_payment_configs_business ON payment_provider_configs(business_id, provider);
    CREATE INDEX IF NOT EXISTS idx_bank_accounts_business ON business_bank_accounts(business_id, is_active);
    CREATE INDEX IF NOT EXISTS idx_bank_transfers_business ON bank_transfer_submissions(business_id, status);
    CREATE INDEX IF NOT EXISTS idx_virtual_accounts_business ON virtual_payment_accounts(business_id, transaction_ref);
    CREATE INDEX IF NOT EXISTS idx_order_items_dept_order ON order_items(department_order_id);
    CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
    CREATE INDEX IF NOT EXISTS idx_order_items_product ON order_items(product_id);
    CREATE INDEX IF NOT EXISTS idx_dept_orders_order ON department_orders(order_id);
    CREATE INDEX IF NOT EXISTS idx_dept_orders_biz_dept_created ON department_orders(business_id, department_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_orders_customer_created ON orders(customer_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_orders_gateway_ref ON orders(gateway_ref);
    CREATE INDEX IF NOT EXISTS idx_orders_biz_status_created ON orders(business_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_reservations_customer_created ON reservations(customer_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_reservations_room_active_dates ON reservations(room_id, status, check_in_date, check_out_date);
    CREATE INDEX IF NOT EXISTS idx_reservations_gateway_ref ON reservations(gateway_ref);
    CREATE INDEX IF NOT EXISTS idx_payments_biz_dept_created ON payments(business_id, department_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_payments_biz_created ON payments(business_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_payments_recorded_by ON payments(recorded_by_user_id, business_id, status);
    CREATE INDEX IF NOT EXISTS idx_tables_biz_branch ON tables(business_id, branch_id, table_number);
    CREATE INDEX IF NOT EXISTS idx_tables_qr_token ON tables(qr_token);
    CREATE INDEX IF NOT EXISTS idx_rooms_qr_token ON rooms(qr_token);
    CREATE INDEX IF NOT EXISTS idx_closing_reports_biz_closed ON daily_closing_reports(business_id, closed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_products_marketplace ON products(is_active, is_available, product_type, selling_price);
    CREATE INDEX IF NOT EXISTS idx_businesses_status_created ON businesses(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_folio_charges_source ON folio_charges(folio_id, source_type, source_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_token_active ON sessions(token_hash, expires_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_biz_client_tx_unique ON orders(business_id, client_tx_id) WHERE client_tx_id IS NOT NULL AND client_tx_id != '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_biz_client_tx_unique ON payments(business_id, client_tx_id) WHERE client_tx_id IS NOT NULL AND client_tx_id != '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_movements_biz_client_tx_unique ON stock_movements(business_id, client_tx_id) WHERE client_tx_id IS NOT NULL AND client_tx_id != '';
    CREATE INDEX IF NOT EXISTS idx_sync_receipts_client_tx_entity ON sync_receipts(client_tx_id, entity_type);
    CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_expires ON auth_rate_limit_buckets(expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_lock ON auth_rate_limit_buckets(key_hash, locked_until_ms);
    CREATE INDEX IF NOT EXISTS idx_global_catalogue_dept_cat ON global_food_catalogue(department_type, product_type, super_category, is_active);
    CREATE INDEX IF NOT EXISTS idx_expenses_biz_branch_date ON expenses(business_id, branch_id, expense_date DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_expenses_biz_status ON expenses(business_id, status);
    CREATE INDEX IF NOT EXISTS idx_expenses_biz_cashier_session ON expenses(business_id, cashier_session_id) WHERE cashier_session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_payments_biz_status_type_created ON payments(business_id, status, payment_type, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_payments_branch_status ON payments(branch_id, status);
    CREATE INDEX IF NOT EXISTS idx_payments_cashier_session ON payments(business_id, cashier_session_id) WHERE cashier_session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments(order_id) WHERE order_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_payments_reservation_id ON payments(reservation_id) WHERE reservation_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_dept_orders_shift ON department_orders(shift_id);
    CREATE INDEX IF NOT EXISTS idx_dept_orders_escalation ON department_orders(status, escalated_at, response_deadline_at);
    CREATE INDEX IF NOT EXISTS idx_stock_movements_shift_product ON stock_movements(shift_id, product_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_stock_movements_biz_type_created ON stock_movements(business_id, movement_type, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_stock_movements_biz_dept_created ON stock_movements(business_id, department_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_recipes_biz ON recipes(business_id);
    CREATE INDEX IF NOT EXISTS idx_recipes_ingredient ON recipes(ingredient_product_id);
    CREATE INDEX IF NOT EXISTS idx_menu_publish_logs_biz_pub ON menu_publish_logs(business_id, published_at DESC);
    CREATE INDEX IF NOT EXISTS idx_special_override_items_ov ON special_menu_override_items(override_id);
    CREATE INDEX IF NOT EXISTS idx_po_biz_branch_created ON purchase_orders(business_id, branch_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_poi_po_id ON purchase_order_items(purchase_order_id);
    CREATE INDEX IF NOT EXISTS idx_suppliers_biz_name ON suppliers(business_id, name);
    CREATE INDEX IF NOT EXISTS idx_products_biz_active_qty ON products(business_id, is_active, current_qty);
    CREATE INDEX IF NOT EXISTS idx_products_biz_type_active ON products(business_id, product_type, is_active);
    CREATE INDEX IF NOT EXISTS idx_notifications_biz_user_cat_created ON notifications(business_id, recipient_user_id, category, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sync_receipts_type_status_created ON sync_receipts(entity_type, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_email_campaigns_created ON email_campaigns(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_reservations_biz_created ON reservations(business_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_shifts_status_close ON shifts(status, scheduled_close_at);
    CREATE TABLE IF NOT EXISTS ceo_birthday_profiles (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      date_of_birth TEXT NOT NULL DEFAULT '',
      birthday_greetings_enabled INTEGER NOT NULL DEFAULT 1 CHECK(birthday_greetings_enabled IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(business_id, user_id),
      UNIQUE(user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ceo_birthday_profiles_dob_enabled
      ON ceo_birthday_profiles(birthday_greetings_enabled, date_of_birth)
      WHERE date_of_birth != '' AND birthday_greetings_enabled = 1;
    CREATE TABLE IF NOT EXISTS ceo_birthday_greetings (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      celebration_year INTEGER NOT NULL,
      celebration_date TEXT NOT NULL,
      recipient_email TEXT NOT NULL,
      recipient_name TEXT NOT NULL DEFAULT '',
      business_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'processing' CHECK(status IN ('processing', 'sent', 'retrying', 'failed', 'skipped')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      next_retry_at TEXT,
      lease_token TEXT NOT NULL DEFAULT '',
      lease_expires_at TEXT,
      provider TEXT NOT NULL DEFAULT '',
      provider_message_id TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      scheduled_for_lagos_at TEXT NOT NULL DEFAULT '',
      sent_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(business_id, user_id, celebration_year)
    );
    CREATE INDEX IF NOT EXISTS idx_ceo_birthday_greetings_year_status ON ceo_birthday_greetings(celebration_year, status, next_retry_at);
    CREATE INDEX IF NOT EXISTS idx_ceo_birthday_greetings_biz_year ON ceo_birthday_greetings(business_id, celebration_year);
  `);
}

function getSqliteInstance(): NodeDatabaseSync {
  const targetPath = process.env.HOSPITALITY_DB_PATH
    ? path.resolve(process.env.HOSPITALITY_DB_PATH)
    : path.resolve(process.cwd(), 'data', 'hospitality.db');

  if (globalForDb.__hospitalitySqlite && globalForDb.__hospitalitySqlitePath === targetPath) {
    return globalForDb.__hospitalitySqlite;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const database = new DatabaseSync(targetPath);
  try {
    database.exec('PRAGMA journal_mode = WAL;');
    database.exec('PRAGMA foreign_keys = ON;');
    database.exec('PRAGMA busy_timeout = 5000;');
    database.exec(SQLITE_SCHEMA_SQL);
    ensureSchemaUpgradesSqlite(database);
  } catch (err) {
    try {
      database.close();
    } catch {
      // ignore close error
    }
    throw err;
  }

  globalForDb.__hospitalitySqlite = database;
  globalForDb.__hospitalitySqlitePath = targetPath;
  return database;
}

export function getPgPool(): Pool {
  if (globalForDb.__hospitalityPgPool) {
    return globalForDb.__hospitalityPgPool;
  }
  configurePgTypes();
  const connStr = process.env.DATABASE_URL!;
  validateRestrictedRuntimeDatabaseUrl(connStr);
  const isLocal = connStr.includes('localhost') || connStr.includes('127.0.0.1');
  const isSessionPooler = connStr.includes('pooler.supabase.com:5432');
  const defaultPoolMax = isSessionPooler
    ? process.env.VERCEL
      ? 3
      : 10
    : process.env.VERCEL
      ? 10
      : 25;
  const poolMax = Math.max(2, Math.min(100, Number(process.env.PG_POOL_MAX || defaultPoolMax)));
  const pool = new Pool({
    connectionString: connStr,
    max: poolMax,
    idleTimeoutMillis: process.env.VERCEL ? 10000 : 20000,
    connectionTimeoutMillis: 15000,
    statement_timeout: 15000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    allowExitOnIdle: Boolean(process.env.VERCEL),
    application_name: 'hospitality_os',
    ssl: isLocal && !connStr.includes('sslmode=require') ? undefined : { rejectUnauthorized: false },
  });
  pool.on('error', (err) => {
    // Log idle pooled socket termination safely without crashing Node workers
    console.warn('[PG Pool] Client error:', err?.message || String(err));
  });
  globalForDb.__hospitalityPgPool = pool;
  return pool;
}

export interface PgQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface TrialClaimsRlsDiagnostic {
  valid: boolean;
  reasons: string[];
}

function isStrictTenantContextExpr(rawExpr: unknown): boolean {
  const norm = String(rawExpr || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return false;
  if (
    norm.includes('is null') ||
    norm.includes("= ''") ||
    norm.includes("<> 'hospitality_rls_enforced'") ||
    norm.includes(' or ')
  ) {
    return false;
  }
  return (
    norm.includes('business_id =') &&
    norm.includes("nullif(current_setting('app.current_business_id'")
  );
}

/**
 * Verifies live PostgreSQL RLS enforcement on public.trial_claims:
 * - RLS enabled
 * - Only strict policy trial_claims_tenant_isolation exists (legacy trial_claims_platform_access dropped)
 * - Policy scoped exclusively to hospitality_rls_enforced
 * - Both USING and WITH CHECK require non-empty app.current_business_id matching business_id
 * - hospitality_rls_enforced holds SELECT/INSERT/UPDATE/DELETE grants
 * - PUBLIC, anon, authenticated, and service_role hold zero table privileges
 */
export async function verifyTrialClaimsStrictRls(
  queryable: PgQueryable
): Promise<TrialClaimsRlsDiagnostic> {
  const reasons: string[] = [];

  const rlsRes = await queryable.query(
    `SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'trial_claims'`
  );
  if (rlsRes.rows.length === 0 || rlsRes.rows[0]?.rowsecurity !== true) {
    reasons.push('Row-level security is not enabled on public.trial_claims.');
  }

  const polRes = await queryable.query(
    `SELECT policyname, permissive, roles::text[] AS roles_arr, cmd, qual, with_check
     FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'trial_claims'`
  );
  const policies = polRes.rows;

  const legacyPol = policies.find((p) => String(p.policyname) === 'trial_claims_platform_access');
  if (legacyPol) {
    reasons.push('Legacy policy trial_claims_platform_access is still present on public.trial_claims.');
  }

  const strictPol = policies.find((p) => String(p.policyname) === 'trial_claims_tenant_isolation');
  if (!strictPol) {
    reasons.push('Required strict policy trial_claims_tenant_isolation is missing on public.trial_claims.');
  } else {
    const rawRoles = strictPol.roles_arr;
    const rolesArr = Array.isArray(rawRoles)
      ? rawRoles.map((r) => String(r))
      : typeof rawRoles === 'string'
        ? rawRoles.replace(/^\{|\}$/g, '').split(',').filter(Boolean)
        : [];
    if (rolesArr.length !== 1 || rolesArr[0] !== 'hospitality_rls_enforced') {
      reasons.push(
        `Policy trial_claims_tenant_isolation must target exclusively hospitality_rls_enforced (found: ${rolesArr.join(',') || 'none'}).`
      );
    }
    if (String(strictPol.cmd || '').toUpperCase() !== 'ALL' || String(strictPol.permissive || '').toUpperCase() !== 'PERMISSIVE') {
      reasons.push('Policy trial_claims_tenant_isolation must be a PERMISSIVE FOR ALL policy.');
    }
    if (!isStrictTenantContextExpr(strictPol.qual)) {
      reasons.push('Policy trial_claims_tenant_isolation USING expression does not strictly enforce non-empty app.current_business_id.');
    }
    if (!isStrictTenantContextExpr(strictPol.with_check)) {
      reasons.push('Policy trial_claims_tenant_isolation WITH CHECK expression does not strictly enforce non-empty app.current_business_id.');
    }
  }

  if (policies.some((p) => !['trial_claims_tenant_isolation'].includes(String(p.policyname)))) {
    const extras = policies
      .map((p) => String(p.policyname))
      .filter((n) => n !== 'trial_claims_tenant_isolation');
    if (extras.length > 0 && !extras.every((n) => n === 'trial_claims_platform_access')) {
      reasons.push(`Unexpected extra policies on public.trial_claims: ${extras.join(', ')}.`);
    }
  }

  const grantRes = await queryable.query(
    `SELECT grantee, privilege_type
     FROM information_schema.role_table_grants
     WHERE table_schema = 'public' AND table_name = 'trial_claims'
       AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role', 'hospitality_rls_enforced')`
  );
  const rlsPrivs = new Set<string>();
  const unwantedPrivs: string[] = [];
  for (const g of grantRes.rows) {
    const grantee = String(g.grantee);
    const priv = String(g.privilege_type).toUpperCase();
    if (grantee === 'hospitality_rls_enforced') {
      rlsPrivs.add(priv);
    } else if (
      grantee === 'PUBLIC' ||
      grantee === 'anon' ||
      grantee === 'authenticated' ||
      grantee === 'service_role'
    ) {
      unwantedPrivs.push(`${grantee}:${priv}`);
    }
  }

  for (const reqPriv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    if (!rlsPrivs.has(reqPriv)) {
      reasons.push(`Role hospitality_rls_enforced is missing ${reqPriv} grant on public.trial_claims.`);
    }
  }
  if (unwantedPrivs.length > 0) {
    reasons.push(
      `Unexpected table privileges remain for public/anon/authenticated/service_role: ${unwantedPrivs.join(', ')}.`
    );
  }

  return {
    valid: reasons.length === 0,
    reasons,
  };
}

const PG_SCHEMA_MIGRATION_ADVISORY_LOCK_KEY = 78018019;

const EMBEDDED_TRIAL_CLAIMS_MIGRATIONS: Readonly<Record<string, string>> = {
  '018_trial_claims_rls_strict_policy.sql': `-- 018: Strict Tenant-Isolation RLS Policy & Privilege Hardening for public.trial_claims
-- Forward-only, transactional, and safely repeatable.
-- Replaces legacy broad {public} trial_claims_platform_access policy without modifying existing
-- businesses, customers, subscriptions, or trial_claims records.
-- NOTE: trial_claims.id is TEXT PRIMARY KEY generated in application code via crypto.randomUUID(),
-- so no sequence privileges are required.

BEGIN;

REVOKE ALL ON TABLE public.trial_claims FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.trial_claims FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.trial_claims FROM authenticated;
  END IF;
END $$;

ALTER TABLE public.trial_claims ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS trial_claims_platform_access ON public.trial_claims;
DROP POLICY IF EXISTS trial_claims_tenant_isolation ON public.trial_claims;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist; run migration 008 before 018.';
  END IF;

  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trial_claims TO hospitality_rls_enforced;

  CREATE POLICY trial_claims_tenant_isolation ON public.trial_claims
    FOR ALL
    TO hospitality_rls_enforced
    USING (
      business_id = NULLIF(current_setting('app.current_business_id', true), '')
    )
    WITH CHECK (
      business_id = NULLIF(current_setting('app.current_business_id', true), '')
    );
END $$;

COMMIT;`,
  '019_trial_claims_service_role_privilege_hardening.sql': `-- 019: Least-Privilege service_role Hardening for public.trial_claims
-- Forward-only, transactional, and safely repeatable.
-- Conditionally revokes all table privileges on public.trial_claims from service_role
-- if that PostgreSQL role exists, while preserving required SELECT, INSERT, UPDATE, DELETE
-- privileges for hospitality_rls_enforced and preserving all existing business,
-- subscription, and trial_claims records.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.trial_claims FROM service_role;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
    RAISE EXCEPTION 'Required role hospitality_rls_enforced does not exist; run migrations 008 and 018 before 019.';
  END IF;

  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trial_claims TO hospitality_rls_enforced;
END $$;

COMMIT;`,
};

export function resolvePgMigrationSql(filename: string): string {
  const candidates = [
    path.resolve(process.cwd(), 'supabase', 'migrations', filename),
    path.resolve(__dirname, '..', '..', '..', 'supabase', 'migrations', filename),
  ];
  for (const migrationPath of candidates) {
    if (fs.existsSync(migrationPath)) {
      return fs.readFileSync(migrationPath, 'utf8');
    }
  }
  const embedded = EMBEDDED_TRIAL_CLAIMS_MIGRATIONS[filename];
  if (embedded) {
    return embedded;
  }
  throw new Error(`Required PostgreSQL migration file not found: ${filename}`);
}

async function runPgMigrationFile(queryable: PgQueryable, filename: string): Promise<void> {
  const sql = resolvePgMigrationSql(filename);
  await queryable.query(sql);
}

function isPgConcurrentDdlError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    code === '40001' ||
    code === '40P01' ||
    code === 'XX000' ||
    msg.includes('tuple concurrently updated') ||
    msg.includes('deadlock detected')
  );
}

export interface ExtendedSchemaReadinessDiagnostic {
  valid: boolean;
  reasons: string[];
  failedChecks: string[];
  checkedSummary: {
    tablesChecked: number;
    columnsChecked: number;
    indexesChecked: number;
    functionsChecked: number;
    forceRlsChecked: number;
    policiesChecked: number;
    rolesChecked: number;
  };
}

export interface PgReadinessEvaluation {
  ready: boolean;
  ready019: boolean;
  need018: boolean;
  need019: boolean;
  reasons: string[];
  row: {
    table_cnt: number;
    col_cnt: number;
    rls_cnt: number;
    perf_idx_cnt: number;
    integrity_cnt: number;
    reg_stage_cnt: number;
    deliv_cnt: number;
    ent_013_cnt: number;
    rls_014_cnt: number;
    rate_limit_016_cnt: number;
    trial_017_cnt: number;
    rls_018_pol_cnt: number;
    rls_018_legacy_cnt: number;
    rls_018_enabled_cnt: number;
    rls_018_unwanted_cnt: number;
    rls_019_service_role_cnt: number;
    rls_018_grants_cnt: number;
  } | undefined;
  strictRlsDiag?: TrialClaimsRlsDiagnostic;
  extendedSchemaDiag?: ExtendedSchemaReadinessDiagnostic;
}

const REQUIRED_TABLES_020_TO_029: ReadonlyArray<{ migration: string; table: string }> = [
  { migration: '022', table: 'employee_invitations' },
  { migration: '022', table: 'ownership_transfers' },
  { migration: '022', table: 'security_logs' },
  { migration: '024', table: 'maintenance_requests' },
  { migration: '024', table: 'maintenance_attachments' },
  { migration: '024', table: 'maintenance_expenses' },
  { migration: '024', table: 'maintenance_events' },
  { migration: '025', table: 'platform_roles' },
  { migration: '025', table: 'platform_staff_profiles' },
  { migration: '025', table: 'platform_mfa_credentials' },
  { migration: '025', table: 'platform_staff_invitations' },
  { migration: '025', table: 'platform_staff_team_transfers' },
  { migration: '025', table: 'business_restrictions' },
  { migration: '025', table: 'support_ticket_escalations' },
  { migration: '025', table: 'support_ticket_internal_notes' },
  { migration: '025', table: 'support_ticket_attachments' },
  { migration: '025', table: 'business_risk_assessments' },
  { migration: '025', table: 'business_compliance_cases' },
  { migration: '025', table: 'support_access_grants' },
  { migration: '025', table: 'business_deletion_requests' },
  { migration: '026', table: 'support_ticket_events' },
  { migration: '026', table: 'support_sla_policies' },
  { migration: '027', table: 'business_verification_documents' },
  { migration: '027', table: 'business_verification_history' },
  { migration: '027', table: 'subscription_refund_requests' },
  { migration: '027', table: 'gnv_reconciliation_records' },
  { migration: '027', table: 'platform_health_snapshots' },
  { migration: '027', table: 'platform_incidents' },
  { migration: '027', table: 'platform_incident_events' },
  { migration: '027', table: 'platform_alerts' },
];

const REQUIRED_COLUMNS_020_TO_029: ReadonlyArray<{ migration: string; table: string; column: string }> = [
  { migration: '020', table: 'businesses', column: 'owner_user_id' },
  { migration: '020', table: 'branches', column: 'status' },
  { migration: '020', table: 'departments', column: 'status' },
  { migration: '021', table: 'branches', column: 'manager_user_id' },
  { migration: '021', table: 'branches', column: 'settings_json' },
  { migration: '023', table: 'users', column: 'must_change_password' },
  { migration: '023', table: 'employees', column: 'created_by_user_id' },
  { migration: '023', table: 'employees', column: 'activated_at' },
  { migration: '025', table: 'sessions', column: 'last_active_at' },
  { migration: '025', table: 'sessions', column: 'absolute_expires_at' },
  { migration: '025', table: 'sessions', column: 'mfa_verified_at' },
  { migration: '025', table: 'sessions', column: 'portal_scope' },
  { migration: '025', table: 'businesses', column: 'admin_status_locked' },
  { migration: '025', table: 'support_tickets', column: 'current_tier' },
  { migration: '025', table: 'support_tickets', column: 'team_super_admin_id' },
  { migration: '026', table: 'support_tickets', column: 'severity' },
  { migration: '026', table: 'support_tickets', column: 'target_role_slug' },
  { migration: '026', table: 'support_tickets', column: 'sla_response_due_at' },
  { migration: '026', table: 'support_tickets', column: 'client_tx_id' },
  { migration: '026', table: 'support_ticket_attachments', column: 'storage_provider' },
  { migration: '027', table: 'businesses', column: 'verification_submitted_at' },
  { migration: '027', table: 'subscription_plans', column: 'billing_interval' },
  { migration: '027', table: 'subscription_plans', column: 'upgrade_policy' },
  { migration: '027', table: 'licences', column: 'revoked_at' },
  { migration: '027', table: 'platform_subscription_ledger', column: 'reconciliation_status' },
];

const REQUIRED_FUNCTIONS_020_TO_029: ReadonlyArray<{
  migration: string;
  name: string;
  argTypes: string;
  secDef: boolean;
  grantHosAppPool?: boolean;
  grantRlsRole?: boolean;
}> = [
  { migration: '020', name: 'prevent_audit_log_mutation', argTypes: '', secDef: false },
  { migration: '026', name: 'prevent_support_ticket_event_mutation', argTypes: '', secDef: false },
  { migration: '027', name: 'prevent_biz_verification_history_mutation', argTypes: '', secDef: false },
  { migration: '027', name: 'prevent_platform_ledger_delete', argTypes: '', secDef: false },
  {
    migration: '028',
    name: 'lookup_employee_invitation_by_token_hash',
    argTypes: 'text',
    secDef: true,
    grantHosAppPool: true,
    grantRlsRole: true,
  },
  {
    migration: '029',
    name: 'rls_rider_owns_order_delivery',
    argTypes: 'text',
    secDef: true,
    grantRlsRole: true,
  },
  { migration: '029', name: 'auth_check_email_exists', argTypes: 'text', secDef: true, grantHosAppPool: true },
  {
    migration: '029',
    name: 'auth_lookup_login_user_by_email',
    argTypes: 'text',
    secDef: true,
    grantHosAppPool: true,
  },
  { migration: '029', name: 'auth_lookup_user_for_otp', argTypes: 'text', secDef: true, grantHosAppPool: true },
  {
    migration: '029',
    name: 'auth_issue_email_otp',
    argTypes: 'text, text, text, text, text, integer, timestamp with time zone, integer, boolean',
    secDef: true,
    grantHosAppPool: true,
  },
  {
    migration: '029',
    name: 'auth_get_active_email_otp',
    argTypes: 'text, text',
    secDef: true,
    grantHosAppPool: true,
  },
  {
    migration: '029',
    name: 'auth_consume_or_increment_otp',
    argTypes: 'text, text',
    secDef: true,
    grantHosAppPool: true,
  },
  {
    migration: '029',
    name: 'auth_resolve_session_by_token_hash',
    argTypes: 'text',
    secDef: true,
    grantHosAppPool: true,
  },
  { migration: '029', name: 'auth_get_user_session_ttl_meta', argTypes: 'text', secDef: true, grantHosAppPool: true },
  {
    migration: '029',
    name: 'auth_create_user_session',
    argTypes: 'text, text, text, text, text, text, text, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, text',
    secDef: true,
    grantHosAppPool: true,
  },
  {
    migration: '029',
    name: 'auth_touch_or_revoke_session',
    argTypes: 'text, text, text, timestamp with time zone, timestamp with time zone',
    secDef: true,
    grantHosAppPool: true,
  },
  { migration: '029', name: 'auth_get_user_password_state', argTypes: 'text', secDef: true, grantHosAppPool: true },
  {
    migration: '029',
    name: 'auth_update_user_password',
    argTypes: 'text, text, boolean, boolean',
    secDef: true,
    grantHosAppPool: true,
  },
  { migration: '029', name: 'auth_mark_user_email_verified', argTypes: 'text', secDef: true, grantHosAppPool: true },
  {
    migration: '029',
    name: 'auth_register_customer_account',
    argTypes: 'text, text, text, text, text, text, text, integer',
    secDef: true,
    grantHosAppPool: true,
  },
  { migration: '029', name: 'auth_lookup_platform_mfa_user', argTypes: 'text', secDef: true, grantHosAppPool: true },
  {
    migration: '029',
    name: 'auth_record_system_audit_log',
    argTypes: 'text, text, text, text, text, text, text, text, text, text, text, text',
    secDef: true,
    grantHosAppPool: true,
  },
  {
    migration: '029',
    name: 'auth_record_system_email_delivery_log',
    argTypes: 'text, text, text, text, text, text, text, text, text, text, text, text, timestamp with time zone, timestamp with time zone',
    secDef: true,
    grantHosAppPool: true,
  },
  {
    migration: '029',
    name: 'onboarding_lookup_registration_receipt',
    argTypes: 'text',
    secDef: true,
    grantHosAppPool: true,
  },
  { migration: '029', name: 'public_get_platform_qr_domain', argTypes: '', secDef: true, grantHosAppPool: true },
  {
    migration: '029',
    name: 'public_lookup_email_contact_by_token',
    argTypes: 'text',
    secDef: true,
    grantHosAppPool: true,
  },
  {
    migration: '029',
    name: 'public_update_email_preference_by_token',
    argTypes: 'text, integer, integer',
    secDef: true,
    grantHosAppPool: true,
  },
  { migration: '029', name: 'public_resolve_qr_target', argTypes: 'text', secDef: true, grantHosAppPool: true },
];

const REQUIRED_FORCE_RLS_TABLES_024_TO_029: ReadonlyArray<{ migration: string; table: string }> = [
  { migration: '024', table: 'maintenance_requests' },
  { migration: '024', table: 'maintenance_attachments' },
  { migration: '024', table: 'maintenance_expenses' },
  { migration: '024', table: 'maintenance_events' },
  { migration: '025', table: 'platform_roles' },
  { migration: '025', table: 'platform_staff_profiles' },
  { migration: '025', table: 'platform_mfa_credentials' },
  { migration: '025', table: 'platform_staff_invitations' },
  { migration: '025', table: 'platform_staff_team_transfers' },
  { migration: '025', table: 'business_restrictions' },
  { migration: '025', table: 'support_ticket_escalations' },
  { migration: '025', table: 'support_ticket_internal_notes' },
  { migration: '025', table: 'support_ticket_attachments' },
  { migration: '025', table: 'business_risk_assessments' },
  { migration: '025', table: 'business_compliance_cases' },
  { migration: '025', table: 'support_access_grants' },
  { migration: '025', table: 'business_deletion_requests' },
  { migration: '026', table: 'support_ticket_events' },
  { migration: '026', table: 'support_sla_policies' },
  { migration: '026', table: 'subscription_notifications' },
  { migration: '026', table: 'email_delivery_logs' },
  { migration: '027', table: 'business_verification_documents' },
  { migration: '027', table: 'business_verification_history' },
  { migration: '027', table: 'subscription_refund_requests' },
  { migration: '027', table: 'gnv_reconciliation_records' },
  { migration: '027', table: 'platform_health_snapshots' },
  { migration: '027', table: 'platform_incidents' },
  { migration: '027', table: 'platform_incident_events' },
  { migration: '027', table: 'platform_alerts' },
  { migration: '028', table: 'audit_logs' },
  { migration: '028', table: 'employee_invitations' },
  { migration: '028', table: 'subscriptions' },
  { migration: '029', table: 'users' },
  { migration: '029', table: 'sessions' },
  { migration: '029', table: 'email_otp_codes' },
  { migration: '029', table: 'support_tickets' },
  { migration: '029', table: 'support_ticket_messages' },
  { migration: '029', table: 'business_email_contacts' },
  { migration: '030', table: 'businesses' },
  { migration: '030', table: 'customers' },
  { migration: '030', table: 'orders' },
  { migration: '030', table: 'deliveries' },
  { migration: '030', table: 'riders' },
  { migration: '030', table: 'notifications' },
  { migration: '030', table: 'licences' },
  { migration: '030', table: 'subscription_invoices' },
  { migration: '030', table: 'subscription_payments' },
  { migration: '030', table: 'payment_webhook_events' },
  { migration: '030', table: 'branches' },
  { migration: '030', table: 'departments' },
  { migration: '030', table: 'products' },
  { migration: '030', table: 'rooms' },
  { migration: '030', table: 'room_categories' },
  { migration: '030', table: 'reservations' },
  { migration: '030', table: 'customer_folios' },
  { migration: '030', table: 'folio_charges' },
  { migration: '030', table: 'payments' },
  { migration: '030', table: 'department_orders' },
  { migration: '030', table: 'order_items' },
  { migration: '030', table: 'order_eta_history' },
  { migration: '030', table: 'guest_registrations' },
  { migration: '030', table: 'virtual_payment_accounts' },
  { migration: '030', table: 'customer_notification_logs' },
  { migration: '030', table: 'rider_assignments' },
  { migration: '030', table: 'rider_cash_ledger' },
  { migration: '030', table: 'delivery_issues' },
  { migration: '030', table: 'delivery_location_updates' },
  { migration: '030', table: 'bank_transfer_submissions' },
  { migration: '030', table: 'business_payment_methods' },
];

const REQUIRED_POLICIES_025_TO_032: ReadonlyArray<{ migration: string; table: string; policy: string }> = [
  { migration: '025', table: 'audit_logs', policy: 'tenant_isolation_audit_logs' },
  { migration: '025', table: 'platform_roles', policy: 'platform_admin_only_platform_roles' },
  { migration: '025', table: 'platform_staff_profiles', policy: 'platform_admin_only_platform_staff_profiles' },
  { migration: '025', table: 'platform_mfa_credentials', policy: 'platform_admin_only_platform_mfa_credentials' },
  { migration: '026', table: 'support_sla_policies', policy: 'sla_policies_read_all' },
  { migration: '026', table: 'support_sla_policies', policy: 'sla_policies_admin_write' },
  { migration: '026', table: 'email_delivery_logs', policy: 'tenant_isolation_email_delivery_logs' },
  { migration: '026', table: 'subscription_notifications', policy: 'tenant_isolation_sub_notifications' },
  { migration: '027', table: 'subscriptions', policy: 'tenant_isolation_subscriptions' },
  { migration: '027', table: 'gnv_reconciliation_records', policy: 'platform_admin_only_gnv_reconciliation_records' },
  { migration: '027', table: 'platform_subscription_ledger', policy: 'tenant_or_platform_platform_subscription_ledger' },
  { migration: '029', table: 'subscription_plans', policy: 'hos_app_pool_read_subscription_plans' },
  { migration: '029', table: 'businesses', policy: 'hos_app_pool_read_active_businesses' },
  { migration: '029', table: 'businesses', policy: 'rls_enforced_businesses_access' },
  { migration: '029', table: 'users', policy: 'users_rls_isolation' },
  { migration: '029', table: 'sessions', policy: 'sessions_rls_isolation' },
  { migration: '029', table: 'email_otp_codes', policy: 'email_otp_codes_rls_isolation' },
  { migration: '029', table: 'deliveries', policy: 'customer_self_deliveries_select' },
  { migration: '029', table: 'deliveries', policy: 'rider_assigned_deliveries' },
  { migration: '029', table: 'orders', policy: 'rider_assigned_orders_select' },
  { migration: '029', table: 'support_tickets', policy: 'tenant_isolation_support_tickets' },
  { migration: '029', table: 'support_ticket_messages', policy: 'tenant_isolation_support_ticket_messages' },
  { migration: '029', table: 'support_ticket_attachments', policy: 'tenant_or_platform_support_ticket_attachments' },
  { migration: '029', table: 'support_ticket_events', policy: 'tenant_or_platform_support_ticket_events' },
  { migration: '030', table: 'riders', policy: 'rider_self_select' },
  { migration: '030', table: 'riders', policy: 'customer_assigned_riders_select' },
  { migration: '030', table: 'branches', policy: 'tenant_isolation_branches' },
  { migration: '030', table: 'orders', policy: 'tenant_isolation_orders' },
  { migration: '030', table: 'deliveries', policy: 'tenant_isolation_deliveries' },
  { migration: '030', table: 'licences', policy: 'tenant_isolation_licences' },
  { migration: '030', table: 'notifications', policy: 'tenant_isolation_notifications' },
  { migration: '030', table: 'payment_webhook_events', policy: 'tenant_isolation_payment_webhook_events' },
  { migration: '031', table: 'business_profiles', policy: 'hos_app_pool_read_active_business_profiles' },
  { migration: '031', table: 'business_profiles', policy: 'tenant_isolation_business_profiles' },
  { migration: '031', table: 'business_profiles', policy: 'customer_read_business_profiles' },
  { migration: '031', table: 'customers', policy: 'tenant_isolation_customers_select' },
  { migration: '031', table: 'customers', policy: 'tenant_isolation_customers_insert' },
  { migration: '031', table: 'customers', policy: 'tenant_isolation_customers_update' },
  { migration: '031', table: 'customers', policy: 'tenant_isolation_customers_delete' },
  { migration: '031', table: 'customers', policy: 'customer_self_customers_select' },
  { migration: '031', table: 'customers', policy: 'customer_self_customers_update' },
  { migration: '031', table: 'notifications', policy: 'recipient_read_own_notifications' },
  { migration: '031', table: 'notifications', policy: 'recipient_update_own_notifications' },
  { migration: '032', table: 'notifications', policy: 'customer_self_notifications_insert' },
  { migration: '031', table: 'product_categories', policy: 'tenant_isolation_product_categories' },
  { migration: '031', table: 'product_categories', policy: 'customer_read_product_categories' },
  { migration: '031', table: 'customer_reviews', policy: 'tenant_isolation_customer_reviews' },
  { migration: '031', table: 'employees', policy: 'tenant_isolation_employees' },
  { migration: '031', table: 'shifts', policy: 'tenant_isolation_shifts' },
  { migration: '031', table: 'tables', policy: 'tenant_isolation_tables' },
  { migration: '031', table: 'payment_provider_configs', policy: 'tenant_isolation_payment_provider_configs' },
  { migration: '031', table: 'business_bank_accounts', policy: 'tenant_isolation_business_bank_accounts' },
  { migration: '031', table: 'payroll_runs', policy: 'tenant_isolation_payroll_runs' },
  { migration: '031', table: 'payroll_items', policy: 'tenant_isolation_payroll_items' },
  { migration: '031', table: 'password_reset_tokens', policy: 'platform_admin_only_password_reset_tokens' },
  { migration: '031', table: 'platform_settings', policy: 'platform_admin_only_platform_settings' },
  { migration: '031', table: 'platform_settings', policy: 'tenant_read_public_platform_settings' },
  { migration: '031', table: 'email_campaigns', policy: 'platform_admin_only_email_campaigns' },
  { migration: '031', table: 'email_templates', policy: 'platform_admin_only_email_templates' },
  { migration: '031', table: 'email_webhook_events', policy: 'platform_admin_only_email_webhook_events' },
  { migration: '031', table: 'subscription_plans', policy: 'subscription_plans_rls_enforced_read' },
  { migration: '031', table: 'subscription_plans', policy: 'subscription_plans_platform_admin_write' },
  { migration: '031', table: 'promotional_offers', policy: 'promotional_offers_rls_enforced_read' },
  { migration: '031', table: 'promotional_offers', policy: 'promotional_offers_platform_admin_write' },
];

const REQUIRED_TABLES_033: ReadonlyArray<{ migration: string; table: string }> = [
  { migration: '033', table: 'damaged_goods_reports' },
  { migration: '033', table: 'cron_job_executions' },
  { migration: '033', table: 'ceo_birthday_profiles' },
  { migration: '033', table: 'ceo_birthday_greetings' },
];

const REQUIRED_FORCE_RLS_TABLES_033: ReadonlyArray<{ migration: string; table: string }> = [
  { migration: '033', table: 'damaged_goods_reports' },
  { migration: '033', table: 'cron_job_executions' },
  { migration: '033', table: 'ceo_birthday_profiles' },
  { migration: '033', table: 'ceo_birthday_greetings' },
];

const REQUIRED_COLUMNS_033: ReadonlyArray<{ migration: string; table: string; column: string }> = [
  { migration: '033', table: 'global_food_catalogue', column: 'brand' },
  { migration: '033', table: 'global_food_catalogue', column: 'barcode' },
  { migration: '033', table: 'global_food_catalogue', column: 'sku' },
  { migration: '033', table: 'global_food_catalogue', column: 'size_label' },
  { migration: '033', table: 'global_food_catalogue', column: 'bottle_volume_ml' },
  { migration: '033', table: 'global_food_catalogue', column: 'serving_size_ml' },
  { migration: '033', table: 'global_food_catalogue', column: 'available_sizes_json' },
  { migration: '033', table: 'global_food_catalogue', column: 'is_fractional' },
  { migration: '033', table: 'global_food_catalogue', column: 'abv' },
  { migration: '033', table: 'room_categories', column: 'bed_type' },
  { migration: '033', table: 'rooms', column: 'room_name' },
  { migration: '033', table: 'rooms', column: 'bed_type' },
  { migration: '033', table: 'rooms', column: 'max_occupancy' },
  { migration: '033', table: 'rooms', column: 'facilities_json' },
  { migration: '033', table: 'rooms', column: 'primary_image_url' },
  { migration: '033', table: 'tables', column: 'department_id' },
  { migration: '033', table: 'ceo_birthday_profiles', column: 'date_of_birth' },
  { migration: '033', table: 'ceo_birthday_profiles', column: 'birthday_greetings_enabled' },
  { migration: '033', table: 'ceo_birthday_greetings', column: 'lease_token' },
  { migration: '033', table: 'ceo_birthday_greetings', column: 'lease_expires_at' },
];

const REQUIRED_INDEXES_033: ReadonlyArray<string> = [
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

const REQUIRED_FUNCTIONS_033: ReadonlyArray<{
  migration: string;
  name: string;
  argTypes: string;
  secDef: boolean;
  grantHosAppPool?: boolean;
  grantRlsRole?: boolean;
}> = [
  {
    migration: '033',
    name: 'public_opt_out_ceo_birthday_by_token',
    argTypes: 'text',
    secDef: true,
    grantHosAppPool: true,
  },
];

const REQUIRED_POLICIES_033: ReadonlyArray<{ migration: string; table: string; policy: string }> = [
  { migration: '033', table: 'damaged_goods_reports', policy: 'tenant_isolation_damaged_goods_reports' },
  { migration: '033', table: 'cron_job_executions', policy: 'platform_admin_cron_job_executions' },
  { migration: '033', table: 'ceo_birthday_profiles', policy: 'ceo_self_birthday_profiles_isolation' },
  { migration: '033', table: 'ceo_birthday_greetings', policy: 'tenant_isolation_ceo_birthday_greetings' },
];

const FORBIDDEN_LEGACY_POLICIES_030: ReadonlyArray<{ table: string; policy: string }> = [
  { table: 'businesses', policy: 'app_server_access_businesses' },
  { table: 'sessions', policy: 'tenant_isolation_sessions' },
  { table: 'users', policy: 'app_server_access_users' },
  { table: 'email_otp_codes', policy: 'app_server_access_email_otp_codes' },
  { table: 'riders', policy: 'customer_read_riders' },
  { table: 'bank_transfer_submissions', policy: 'tenant_isolation_bank_transfers' },
  { table: 'business_payment_methods', policy: 'tenant_isolation_payment_methods' },
  { table: 'customers', policy: 'tenant_isolation_customers' },
  { table: 'customers', policy: 'customer_self_customers' },
  { table: 'notifications', policy: 'customer_self_notifications' },
  { table: 'auth_rate_limit_buckets', policy: 'auth_rate_limit_service_access' },
  { table: 'password_reset_tokens', policy: 'app_server_access_password_reset_tokens' },
  { table: 'platform_settings', policy: 'app_server_access_platform_settings' },
  { table: 'email_campaigns', policy: 'app_server_access_email_campaigns' },
  { table: 'email_templates', policy: 'app_server_access_email_templates' },
  { table: 'email_webhook_events', policy: 'app_server_access_email_webhook_events' },
  { table: 'subscription_plans', policy: 'app_server_access_subscription_plans' },
  { table: 'promotional_offers', policy: 'app_server_access_promotional_offers' },
  { table: 'external_delivery_providers', policy: 'app_server_access_external_delivery_providers' },
  { table: 'global_food_catalogue', policy: 'app_server_access_global_food_catalogue' },
  { table: 'knowledge_base_articles', policy: 'app_server_access_knowledge_base_articles' },
  { table: 'platform_announcements', policy: 'app_server_access_platform_announcements' },
];

const ALLOWED_UNRESTRICTED_TRUE_POLICIES = new Set<string>([
  'auth_rate_limit_buckets.auth_rate_limit_hos_app_pool',
  'global_food_catalogue.hos_app_pool_read_global_food_catalogue',
  'support_sla_policies.sla_policies_read_all',
]);

const ALLOWED_HOS_APP_POOL_TABLE_SELECT = new Set<string>([
  'auth_rate_limit_buckets',
  'branches',
  'business_profiles',
  'businesses',
  'departments',
  'external_delivery_providers',
  'global_food_catalogue',
  'knowledge_base_articles',
  'platform_announcements',
  'product_categories',
  'products',
  'promotional_offers',
  'room_categories',
  'rooms',
  'subscription_plans',
]);

const UNSAFE_NULL_BUSINESS_FALLBACK_RE =
  /(?:current_setting\s*\(\s*'app\.current_business_id'(?:\s*::\s*text)?\s*,\s*true\s*\)|nullif\s*\(\s*(?:\(\s*)?current_setting\s*\(\s*'app\.current_business_id'(?:\s*::\s*text)?\s*,\s*true\s*\)(?:\s*\))?(?:\s*::\s*text)?\s*,\s*''(?:\s*::\s*text)?\s*\))\s*is\s+null/i;

export async function verifyProductionSchema020To029(
  queryable: PgQueryable,
  options?: { scope?: '029' | '032' | '033' }
): Promise<ExtendedSchemaReadinessDiagnostic> {
  const targetScope = options?.scope ?? '033';
  const include033 = targetScope === '033';
  const tableRes = await queryable.query(
    `SELECT c.relname::text AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS force_rls
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`
  );
  const colRes = await queryable.query(
    `SELECT c.relname::text AS table_name, a.attname::text AS column_name
     FROM pg_catalog.pg_attribute a
     JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`
  );
  const fnRes = await queryable.query(
    `SELECT
       p.proname::text AS function_name,
       pg_catalog.oidvectortypes(p.proargtypes) AS arg_types,
       pg_catalog.pg_get_function_result(p.oid) AS result_types,
       p.prosecdef AS is_secdef,
       COALESCE(pg_catalog.array_to_string(p.proconfig, ','), '') AS fn_config,
       COALESCE(pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE'), FALSE) AS public_exec,
       CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN COALESCE(pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE'), FALSE) ELSE FALSE END AS anon_exec,
       CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN COALESCE(pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE'), FALSE) ELSE FALSE END AS auth_exec,
       CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN COALESCE(pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE'), FALSE) ELSE FALSE END AS service_exec,
       CASE
         WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hos_app_pool')
         THEN COALESCE(pg_catalog.has_function_privilege('hos_app_pool', p.oid, 'EXECUTE'), FALSE)
         ELSE FALSE
       END AS hos_app_pool_exec,
       CASE
         WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hospitality_rls_enforced')
         THEN COALESCE(pg_catalog.has_function_privilege('hospitality_rls_enforced', p.oid, 'EXECUTE'), FALSE)
         ELSE FALSE
       END AS rls_role_exec
     FROM pg_catalog.pg_proc p
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'`
  );
  const polRes = await queryable.query(
    `SELECT tablename::text AS table_name, policyname::text AS policy_name,
           cmd::text AS command,
           roles::text[] AS roles_arr,
           COALESCE(qual::text, '') AS qual, COALESCE(with_check::text, '') AS with_check
     FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'`
  );
  const grantRes = await queryable.query(
    `SELECT table_name::text AS table_name, grantee::text AS grantee, privilege_type::text AS privilege_type
     FROM information_schema.role_table_grants
     WHERE table_schema = 'public'
       AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role', 'hos_app_pool', 'hospitality_rls_enforced')`
  );
  const idxRes = include033
    ? await queryable.query(
        `SELECT indexname::text AS index_name
         FROM pg_catalog.pg_indexes
         WHERE schemaname = 'public'`
      )
    : { rows: [] as Array<{ index_name?: string }> };
  const colPrivRes = await queryable.query(
    `SELECT
       CASE
         WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hos_app_pool')
              AND pg_catalog.to_regclass('public.products') IS NOT NULL
         THEN COALESCE(pg_catalog.has_column_privilege('hos_app_pool', 'public.products', 'purchase_price', 'SELECT'), FALSE)
         ELSE FALSE
       END AS pool_products_purchase_price_select`
  );
  const trigRes = await queryable.query(
    `SELECT tg.tgname::text AS trigger_name, c.relname::text AS table_name
     FROM pg_catalog.pg_trigger tg
     JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND NOT tg.tgisinternal`
  );
  const roleRes = await queryable.query(
    `SELECT
       r.rolname::text AS role_name,
       r.rolsuper AS is_superuser,
       r.rolbypassrls AS has_bypass_rls,
       r.rolinherit AS inherit_enabled,
       r.rolcanlogin AS can_login,
       EXISTS (
         SELECT 1
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relkind IN ('r', 'p')
           AND c.relowner = r.oid
       ) AS owns_public_tables,
       CASE
         WHEN r.rolname = 'hos_app_pool' AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hospitality_rls_enforced')
         THEN pg_catalog.pg_has_role('hos_app_pool', 'hospitality_rls_enforced', 'MEMBER')
         ELSE FALSE
       END AS has_rls_member,
       CASE
         WHEN r.rolname = 'hos_app_pool' AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hospitality_rls_enforced')
         THEN pg_catalog.pg_has_role('hos_app_pool', 'hospitality_rls_enforced', 'USAGE')
         ELSE FALSE
       END AS has_rls_ambient_usage,
       CASE
         WHEN r.rolname = 'hos_app_pool' AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hospitality_rls_enforced')
         THEN pg_catalog.pg_has_role('hos_app_pool', 'hospitality_rls_enforced', 'SET')
         ELSE FALSE
       END AS has_rls_set
     FROM pg_catalog.pg_roles r
     WHERE r.rolname IN ('hos_app_pool', 'hospitality_rls_enforced')`
  );

  const tableMap = new Map<string, { rlsEnabled: boolean; forceRls: boolean }>();
  for (const r of tableRes.rows) {
    tableMap.set(String(r.table_name), {
      rlsEnabled: Boolean(r.rls_enabled),
      forceRls: Boolean(r.force_rls),
    });
  }

  const colSet = new Set<string>(colRes.rows.map((r) => `${String(r.table_name)}.${String(r.column_name)}`));

  const fnMap = new Map<
    string,
    {
      isSecDef: boolean;
      hosAppPoolExec: boolean;
      rlsRoleExec: boolean;
      resultTypes: string;
      fnConfig: string;
      broadExecRoles: string[];
    }
  >();
  for (const r of fnRes.rows) {
    const sig = `${String(r.function_name)}(${String(r.arg_types || '')})`;
    const broadExecRoles: string[] = [];
    if (r.public_exec) broadExecRoles.push('PUBLIC');
    if (r.anon_exec) broadExecRoles.push('anon');
    if (r.auth_exec) broadExecRoles.push('authenticated');
    if (r.service_exec) broadExecRoles.push('service_role');
    fnMap.set(sig, {
      isSecDef: Boolean(r.is_secdef),
      hosAppPoolExec: Boolean(r.hos_app_pool_exec),
      rlsRoleExec: Boolean(r.rls_role_exec),
      resultTypes: String(r.result_types || ''),
      fnConfig: String(r.fn_config || ''),
      broadExecRoles,
    });
  }

  const polSet = new Set<string>(polRes.rows.map((r) => `${String(r.table_name)}.${String(r.policy_name)}`));
  const polExprs = polRes.rows.map((r) => {
    const rawRoles = r.roles_arr;
    const rolesArr = Array.isArray(rawRoles)
      ? rawRoles.map((x) => String(x))
      : typeof rawRoles === 'string'
        ? rawRoles.replace(/^\{|\}$/g, '').split(',').filter(Boolean)
        : [];
    return {
      tableName: String(r.table_name),
      policyName: String(r.policy_name),
      command: String(r.command || ''),
      rolesArr,
      qual: String(r.qual || ''),
      withCheck: String(r.with_check || ''),
    };
  });
  const trigSet = new Set<string>(trigRes.rows.map((r) => `${String(r.table_name)}.${String(r.trigger_name)}`));
  const idxSet = new Set<string>(idxRes.rows.map((r) => String(r.index_name || '')));
  const rlsRoleGrantsMap = new Map<string, Set<string>>();
  for (const g of grantRes.rows) {
    if (String(g.grantee) === 'hospitality_rls_enforced') {
      const tbl = String(g.table_name);
      const privSet = rlsRoleGrantsMap.get(tbl) || new Set<string>();
      privSet.add(String(g.privilege_type).toUpperCase());
      rlsRoleGrantsMap.set(tbl, privSet);
    }
  }

  const roleMap = new Map<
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
  for (const r of roleRes.rows) {
    roleMap.set(String(r.role_name), {
      isSuperuser: Boolean(r.is_superuser),
      hasBypassRls: Boolean(r.has_bypass_rls),
      inheritEnabled: Boolean(r.inherit_enabled),
      canLogin: Boolean(r.can_login),
      hasRlsMember: Boolean(r.has_rls_member),
      hasRlsAmbientUsage: Boolean(r.has_rls_ambient_usage),
      hasRlsSet: Boolean(r.has_rls_set),
      ownsPublicTables: Boolean(r.owns_public_tables),
    });
  }

  const reasons: string[] = [];
  const failedChecks: string[] = [];

  for (const reqTbl of [...REQUIRED_TABLES_020_TO_029, ...(include033 ? REQUIRED_TABLES_033 : [])]) {
    if (!tableMap.has(reqTbl.table)) {
      failedChecks.push(`table:${reqTbl.migration}:${reqTbl.table}`);
      reasons.push(`Missing required table public.${reqTbl.table} (Migration ${reqTbl.migration}).`);
    }
  }

  for (const reqCol of [...REQUIRED_COLUMNS_020_TO_029, ...(include033 ? REQUIRED_COLUMNS_033 : [])]) {
    if (!colSet.has(`${reqCol.table}.${reqCol.column}`)) {
      failedChecks.push(`column:${reqCol.migration}:${reqCol.table}.${reqCol.column}`);
      reasons.push(
        `Missing required column public.${reqCol.table}.${reqCol.column} (Migration ${reqCol.migration}).`
      );
    }
  }

  if (include033) {
    for (const idxName of REQUIRED_INDEXES_033) {
      if (!idxSet.has(idxName)) {
        failedChecks.push(`index:033:${idxName}`);
        reasons.push(`Missing required index public.${idxName} (Migration 033).`);
      }
    }
  }

  for (const reqFn of [...REQUIRED_FUNCTIONS_020_TO_029, ...(include033 ? REQUIRED_FUNCTIONS_033 : [])]) {
    const sig = `${reqFn.name}(${reqFn.argTypes})`;
    const found = fnMap.get(sig);
    if (!found) {
      failedChecks.push(`function:${reqFn.migration}:${sig}`);
      reasons.push(`Missing required function public.${sig} (Migration ${reqFn.migration}).`);
      continue;
    }
    if (reqFn.secDef && !found.isSecDef) {
      failedChecks.push(`function_secdef:${reqFn.migration}:${reqFn.name}`);
      reasons.push(`Function public.${reqFn.name} must be SECURITY DEFINER (Migration ${reqFn.migration}).`);
    }
    if (reqFn.grantHosAppPool && !found.hosAppPoolExec) {
      failedChecks.push(`function_grant_hos_app_pool:${reqFn.migration}:${reqFn.name}`);
      reasons.push(`Role hos_app_pool lacks EXECUTE grant on public.${reqFn.name} (Migration ${reqFn.migration}).`);
    }
    if (reqFn.grantRlsRole && !found.rlsRoleExec) {
      failedChecks.push(`function_grant_rls_role:${reqFn.migration}:${reqFn.name}`);
      reasons.push(
        `Role hospitality_rls_enforced lacks EXECUTE grant on public.${reqFn.name} (Migration ${reqFn.migration}).`
      );
    }
  }

  for (const reqForce of [...REQUIRED_FORCE_RLS_TABLES_024_TO_029, ...(include033 ? REQUIRED_FORCE_RLS_TABLES_033 : [])]) {
    const meta = tableMap.get(reqForce.table);
    if (!meta) continue; // Missing table already recorded above
    if (!meta.rlsEnabled || !meta.forceRls) {
      failedChecks.push(`force_rls:${reqForce.migration}:${reqForce.table}`);
      reasons.push(
        `Table public.${reqForce.table} is missing ENABLE/FORCE ROW LEVEL SECURITY (Migration ${reqForce.migration}).`
      );
    }
  }

  // Dynamic database-wide check across 100% of public tables (no blind spots)
  for (const [tableName, meta] of tableMap.entries()) {
    if (!meta.rlsEnabled) {
      failedChecks.push(`rls_enabled:031:${tableName}`);
      reasons.push(`Public table public.${tableName} is missing ENABLE ROW LEVEL SECURITY (Migration 031).`);
    }
    if (!meta.forceRls) {
      failedChecks.push(`force_rls:031:${tableName}`);
      reasons.push(`Public table public.${tableName} is missing FORCE ROW LEVEL SECURITY (Migration 031).`);
    }
  }

  // Dynamic database-wide SECURITY DEFINER hardening check
  for (const [sig, fnMeta] of fnMap.entries()) {
    if (!fnMeta.isSecDef) continue;
    if (!fnMeta.fnConfig.toLowerCase().includes('search_path=')) {
      failedChecks.push(`secdef_search_path:031:${sig}`);
      reasons.push(`SECURITY DEFINER function public.${sig} lacks fixed search_path configuration (Migration 031).`);
    }
    if (fnMeta.broadExecRoles.length > 0) {
      failedChecks.push(`secdef_broad_exec:031:${sig}`);
      reasons.push(
        `SECURITY DEFINER function public.${sig} grants EXECUTE to ${fnMeta.broadExecRoles.join(', ')} (Migration 031).`
      );
    }
  }

  for (const reqPol of [...REQUIRED_POLICIES_025_TO_032, ...(include033 ? REQUIRED_POLICIES_033 : [])]) {
    if (!polSet.has(`${reqPol.table}.${reqPol.policy}`)) {
      failedChecks.push(`policy:${reqPol.migration}:${reqPol.table}.${reqPol.policy}`);
      reasons.push(
        `Missing required security policy ${reqPol.policy} on public.${reqPol.table} (Migration ${reqPol.migration}).`
      );
    }
  }

  if (include033) {
    const dmgPol = polExprs.find(
      (p) => p.tableName === 'damaged_goods_reports' && p.policyName === 'tenant_isolation_damaged_goods_reports'
    );
    if (dmgPol) {
      const qualNorm = dmgPol.qual.toLowerCase().replace(/\s+/g, '');
      const checkNorm = dmgPol.withCheck.toLowerCase().replace(/\s+/g, '');
      const validDmgPol =
        dmgPol.command.toUpperCase() === 'ALL' &&
        dmgPol.rolesArr.length === 1 &&
        dmgPol.rolesArr[0] === 'hospitality_rls_enforced' &&
        qualNorm.includes("current_setting('app.current_business_id'") &&
        qualNorm.includes('business_id=') &&
        checkNorm.includes("current_setting('app.current_business_id'") &&
        checkNorm.includes('business_id=');
      if (!validDmgPol) {
        failedChecks.push('policy_scope:033:damaged_goods_reports.tenant_isolation_damaged_goods_reports');
        reasons.push(
          'Policy tenant_isolation_damaged_goods_reports must isolate rows per business_id (or platform admin) exclusively for hospitality_rls_enforced (Migration 033).'
        );
      }
    }

    const cronPol = polExprs.find(
      (p) => p.tableName === 'cron_job_executions' && p.policyName === 'platform_admin_cron_job_executions'
    );
    if (cronPol) {
      const qualNorm = cronPol.qual.toLowerCase().replace(/\s+/g, '');
      const checkNorm = cronPol.withCheck.toLowerCase().replace(/\s+/g, '');
      const validCronPol =
        cronPol.command.toUpperCase() === 'ALL' &&
        cronPol.rolesArr.length === 1 &&
        cronPol.rolesArr[0] === 'hospitality_rls_enforced' &&
        qualNorm.includes("current_setting('app.is_platform_admin'") &&
        !qualNorm.includes('app.current_business_id') &&
        checkNorm.includes("current_setting('app.is_platform_admin'") &&
        !checkNorm.includes('app.current_business_id');
      if (!validCronPol) {
        failedChecks.push('policy_scope:033:cron_job_executions.platform_admin_cron_job_executions');
        reasons.push(
          'Policy platform_admin_cron_job_executions must restrict cron telemetry exclusively to platform admins under hospitality_rls_enforced (Migration 033).'
        );
      }
    }

    const bdayPol = polExprs.find(
      (p) => p.tableName === 'ceo_birthday_greetings' && p.policyName === 'tenant_isolation_ceo_birthday_greetings'
    );
    if (bdayPol) {
      const qualNorm = bdayPol.qual.toLowerCase().replace(/\s+/g, '');
      const checkNorm = bdayPol.withCheck.toLowerCase().replace(/\s+/g, '');
      const validBdayPol =
        bdayPol.command.toUpperCase() === 'ALL' &&
        bdayPol.rolesArr.length === 1 &&
        bdayPol.rolesArr[0] === 'hospitality_rls_enforced' &&
        qualNorm.includes("current_setting('app.current_business_id'") &&
        qualNorm.includes('business_id=') &&
        checkNorm.includes("current_setting('app.current_business_id'") &&
        checkNorm.includes('business_id=');
      if (!validBdayPol) {
        failedChecks.push('policy_scope:033:ceo_birthday_greetings.tenant_isolation_ceo_birthday_greetings');
        reasons.push(
          'Policy tenant_isolation_ceo_birthday_greetings must isolate rows per business_id (or platform admin) exclusively for hospitality_rls_enforced (Migration 033).'
        );
      }
    }

    const bdayProfilePol = polExprs.find(
      (p) => p.tableName === 'ceo_birthday_profiles' && p.policyName === 'ceo_self_birthday_profiles_isolation'
    );
    if (bdayProfilePol) {
      const qualNorm = bdayProfilePol.qual.toLowerCase().replace(/\s+/g, '');
      const checkNorm = bdayProfilePol.withCheck.toLowerCase().replace(/\s+/g, '');
      const validProfPol =
        bdayProfilePol.command.toUpperCase() === 'ALL' &&
        bdayProfilePol.rolesArr.length === 1 &&
        bdayProfilePol.rolesArr[0] === 'hospitality_rls_enforced' &&
        qualNorm.includes("current_setting('app.current_business_id'") &&
        qualNorm.includes("current_setting('app.current_user_id'") &&
        qualNorm.includes('owner_user_id') &&
        checkNorm.includes("current_setting('app.current_business_id'") &&
        checkNorm.includes("current_setting('app.current_user_id'") &&
        checkNorm.includes('owner_user_id');
      if (!validProfPol) {
        failedChecks.push('policy_scope:033:ceo_birthday_profiles.ceo_self_birthday_profiles_isolation');
        reasons.push(
          'Policy ceo_self_birthday_profiles_isolation must restrict CEO DOB access exclusively to the verified business owner or platform admin (Migration 033).'
        );
      }
    }

    for (const reqTbl of REQUIRED_TABLES_033) {
      if (!tableMap.has(reqTbl.table)) continue;
      const rlsPrivs = rlsRoleGrantsMap.get(reqTbl.table);
      const missingCrud = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].filter((p) => !rlsPrivs?.has(p));
      if (missingCrud.length > 0) {
        failedChecks.push(`grant_rls_role:033:${reqTbl.table}`);
        reasons.push(
          `Role hospitality_rls_enforced lacks ${missingCrud.join(', ')} grants on public.${reqTbl.table} (Migration 033).`
        );
      }
    }
  }

  const customerNotificationInsertPolicy = polExprs.find(
    (policy) => policy.tableName === 'notifications' && policy.policyName === 'customer_self_notifications_insert'
  );
  if (customerNotificationInsertPolicy) {
    const check = customerNotificationInsertPolicy.withCheck.toLowerCase().replace(/\s+/g, '');
    const correctlyScoped =
      customerNotificationInsertPolicy.command.toUpperCase() === 'INSERT' &&
      customerNotificationInsertPolicy.rolesArr.length === 1 &&
      customerNotificationInsertPolicy.rolesArr[0] === 'hospitality_rls_enforced' &&
      check.includes("current_setting('app.current_user_id") &&
      check.includes("current_setting('app.current_customer_id") &&
      check.includes('recipient_user_id') &&
      check.includes("recipient_role='customer'") &&
      check.includes('business_idisnull') &&
      check.includes('orders') &&
      check.includes('reservations') &&
      check.includes('customer_folios');
    if (!correctlyScoped) {
      failedChecks.push('notification_insert_scope:032:notifications.customer_self_notifications_insert');
      reasons.push(
        'Customer notification INSERT policy must require the customer identity, self recipient, and an associated tenant record (Migration 032).'
      );
    }
  }

  for (const forbid of FORBIDDEN_LEGACY_POLICIES_030) {
    if (polSet.has(`${forbid.table}.${forbid.policy}`)) {
      failedChecks.push(`legacy_policy:030:${forbid.table}.${forbid.policy}`);
      reasons.push(
        `Forbidden permissive legacy policy ${forbid.policy} still exists on public.${forbid.table} (Migration 030/031).`
      );
    }
  }

  for (const p of polExprs) {
    const key = `${p.tableName}.${p.policyName}`;
    if (p.rolesArr.includes('public')) {
      failedChecks.push(`public_role_policy:031:${key}`);
      reasons.push(`Policy ${key} targets broad role PUBLIC instead of hospitality_rls_enforced/hos_app_pool (Migration 031).`);
    }
    if ((p.qual.trim() === 'true' || p.withCheck.trim() === 'true') && !ALLOWED_UNRESTRICTED_TRUE_POLICIES.has(key)) {
      failedChecks.push(`unrestricted_policy:031:${key}`);
      reasons.push(
        `Unrestricted USING/WITH CHECK (true) policy ${key} detected on public.${p.tableName} (Migration 031).`
      );
    }
    if (UNSAFE_NULL_BUSINESS_FALLBACK_RE.test(p.qual) || UNSAFE_NULL_BUSINESS_FALLBACK_RE.test(p.withCheck)) {
      failedChecks.push(`null_fallback_policy:031:${key}`);
      reasons.push(
        `Unsafe app.current_business_id IS NULL fallback in policy ${key} on public.${p.tableName} (Migration 031).`
      );
    }
  }

  // Dynamic role_table_grants & column grant audit
  for (const g of grantRes.rows) {
    const tbl = String(g.table_name);
    const grantee = String(g.grantee);
    const priv = String(g.privilege_type).toUpperCase();
    if (['PUBLIC', 'anon', 'authenticated', 'service_role'].includes(grantee)) {
      failedChecks.push(`unexpected_table_grant:031:${tbl}.${grantee}.${priv}`);
      reasons.push(`Unexpected ${priv} privilege granted to ${grantee} on public.${tbl} (Migration 031).`);
    } else if (grantee === 'hos_app_pool') {
      const allowedPoolPriv =
        tbl === 'auth_rate_limit_buckets'
          ? ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(priv)
          : ALLOWED_HOS_APP_POOL_TABLE_SELECT.has(tbl) && priv === 'SELECT';
      if (!allowedPoolPriv) {
        failedChecks.push(`unexpected_pool_grant:031:${tbl}.${priv}`);
        reasons.push(`Unexpected ${priv} grant on public.${tbl} to hos_app_pool (Migration 031).`);
      }
    }
  }

  if (colPrivRes.rows[0]?.pool_products_purchase_price_select) {
    failedChecks.push('pool_col_grant:031:products.purchase_price');
    reasons.push('Role hos_app_pool must not hold SELECT privilege on public.products.purchase_price (Migration 031).');
  }

  if (tableMap.has('notifications') && !trigSet.has('notifications.trg_notifications_recipient_fields_guard')) {
    failedChecks.push('trigger:031:notifications.trg_notifications_recipient_fields_guard');
    reasons.push('Missing notification recipient field-guard trigger trg_notifications_recipient_fields_guard (Migration 031).');
  }

  const loginLookupFn = fnMap.get('auth_lookup_login_user_by_email(text)');
  if (
    loginLookupFn &&
    (!loginLookupFn.resultTypes.includes('platform_account_status') ||
      !loginLookupFn.resultTypes.includes('platform_employment_status'))
  ) {
    failedChecks.push('function_signature:030:auth_lookup_login_user_by_email');
    reasons.push(
      'Function public.auth_lookup_login_user_by_email must return platform_account_status and platform_employment_status (Migration 030).'
    );
  }

  const rlsRole = roleMap.get('hospitality_rls_enforced');
  if (!rlsRole) {
    failedChecks.push('role:008:hospitality_rls_enforced');
    reasons.push('Missing required role hospitality_rls_enforced.');
  } else if (rlsRole.isSuperuser || rlsRole.hasBypassRls || rlsRole.canLogin) {
    failedChecks.push('role_attrs:008:hospitality_rls_enforced');
    reasons.push('Role hospitality_rls_enforced must be NOLOGIN NOSUPERUSER NOBYPASSRLS.');
  }

  const appPoolRole = roleMap.get('hos_app_pool');
  if (!appPoolRole) {
    failedChecks.push('role:029:hos_app_pool');
    reasons.push('Missing required runtime role hos_app_pool (Migration 029).');
  } else {
    if (
      appPoolRole.isSuperuser ||
      appPoolRole.hasBypassRls ||
      appPoolRole.inheritEnabled ||
      !appPoolRole.canLogin
    ) {
      failedChecks.push('role_attrs:029:hos_app_pool');
      reasons.push('Runtime role hos_app_pool must have LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT.');
    }
    if (!appPoolRole.hasRlsMember || !appPoolRole.hasRlsSet || appPoolRole.hasRlsAmbientUsage) {
      failedChecks.push('role_membership:029:hos_app_pool_to_hospitality_rls_enforced');
      reasons.push(
        'Runtime role hos_app_pool must be able to SET ROLE hospitality_rls_enforced without ambient USAGE (MEMBER=true, SET=true, USAGE=false).'
      );
    }
    if (appPoolRole.ownsPublicTables) {
      failedChecks.push('role_ownership:029:hos_app_pool');
      reasons.push('Runtime role hos_app_pool must not own public tables.');
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
    failedChecks,
    checkedSummary: {
      tablesChecked: tableMap.size,
      columnsChecked: REQUIRED_COLUMNS_020_TO_029.length + (include033 ? REQUIRED_COLUMNS_033.length : 0),
      indexesChecked: include033 ? REQUIRED_INDEXES_033.length : 0,
      functionsChecked: fnMap.size,
      forceRlsChecked: tableMap.size,
      policiesChecked: polExprs.length,
      rolesChecked: 2,
    },
  };
}

export async function evaluatePgReadiness(
  queryable: PgQueryable,
  options?: { scope?: '019' | '029' | '032' | '033' }
): Promise<PgReadinessEvaluation> {
  const scope = options?.scope ?? '033';
  // Single batched metadata round-trip instead of sequential cold-start queries
  const meta = await queryable.query(
    `SELECT
       (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN (
         'users','subscription_plans','email_otp_codes','global_food_catalogue','business_email_contacts','guest_registrations'
       )) AS table_cnt,
       (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'guest_registrations' AND column_name = 'id_expiry_status') AS col_cnt,
       (SELECT COUNT(*) FROM pg_tables WHERE schemaname = 'public' AND tablename = 'business_profiles' AND rowsecurity = true) AS rls_cnt,
       (SELECT COUNT(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_order_items_dept_order') AS perf_idx_cnt,
       (SELECT COUNT(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_orders_biz_client_tx_unique') AS integrity_cnt,
       (SELECT COUNT(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_sync_receipts_client_tx_entity') AS reg_stage_cnt,
       (SELECT COUNT(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_deliveries_biz_status') AS deliv_cnt,
       (SELECT COUNT(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_hr_payroll_runs_biz') AS ent_013_cnt,
       (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'folio_charges' AND policyname = 'tenant_isolation_folio_charges') AS rls_014_cnt,
       (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'auth_rate_limit_buckets' AND column_name = 'locked_until_ms') AS rate_limit_016_cnt,
       (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'trial_claims') AS trial_017_cnt,
       (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'trial_claims' AND policyname = 'trial_claims_tenant_isolation' AND roles::text[] = ARRAY['hospitality_rls_enforced']::text[]) AS rls_018_pol_cnt,
       (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'trial_claims' AND policyname = 'trial_claims_platform_access') AS rls_018_legacy_cnt,
       (SELECT COUNT(*) FROM pg_tables WHERE schemaname = 'public' AND tablename = 'trial_claims' AND rowsecurity = true) AS rls_018_enabled_cnt,
       (SELECT COUNT(*) FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'trial_claims' AND grantee IN ('PUBLIC', 'anon', 'authenticated')) AS rls_018_unwanted_cnt,
       (SELECT COUNT(*) FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'trial_claims' AND grantee = 'service_role') AS rls_019_service_role_cnt,
       (SELECT COUNT(DISTINCT privilege_type) FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'trial_claims' AND grantee = 'hospitality_rls_enforced' AND privilege_type IN ('SELECT','INSERT','UPDATE','DELETE')) AS rls_018_grants_cnt`
  );
  const row = meta.rows[0] as PgReadinessEvaluation['row'];
  const baseReady = Boolean(
    row &&
    Number(row.table_cnt) >= 6 &&
    Number(row.col_cnt) >= 1 &&
    Number(row.rls_cnt) >= 1 &&
    Number(row.perf_idx_cnt) >= 1 &&
    Number(row.integrity_cnt) >= 1 &&
    Number(row.reg_stage_cnt) >= 1 &&
    Number(row.deliv_cnt) >= 1 &&
    Number(row.ent_013_cnt) >= 1 &&
    Number(row.rls_014_cnt) >= 1 &&
    Number(row.rate_limit_016_cnt) >= 1 &&
    Number(row.trial_017_cnt) >= 1
  );
  const need018 =
    !row ||
    Number(row.rls_018_enabled_cnt) < 1 ||
    Number(row.rls_018_pol_cnt) !== 1 ||
    Number(row.rls_018_legacy_cnt) !== 0 ||
    Number(row.rls_018_unwanted_cnt) !== 0 ||
    Number(row.rls_018_grants_cnt) !== 4;
  const need019 = !row || Number(row.rls_019_service_role_cnt) !== 0;

  if (baseReady && !need018 && !need019) {
    const strictRlsDiag = await verifyTrialClaimsStrictRls(queryable);
    const ready019 = strictRlsDiag.valid;
    if (scope === '019') {
      return {
        ready: ready019,
        ready019,
        need018: !strictRlsDiag.valid,
        need019: !strictRlsDiag.valid,
        reasons: strictRlsDiag.reasons,
        row,
        strictRlsDiag,
      };
    }

    const extendedSchemaDiag = await verifyProductionSchema020To029(queryable, {
      scope: scope === '032' ? '032' : scope === '029' ? '029' : '033',
    });
    const combinedReasons = [...strictRlsDiag.reasons, ...extendedSchemaDiag.reasons];
    return {
      ready: ready019 && extendedSchemaDiag.valid,
      ready019,
      need018: !strictRlsDiag.valid,
      need019: !strictRlsDiag.valid,
      reasons: combinedReasons,
      row,
      strictRlsDiag,
      extendedSchemaDiag,
    };
  }

  return {
    ready: false,
    ready019: false,
    need018,
    need019,
    reasons: ['Baseline migrations 001-019 are incomplete.'],
    row,
  };
}

export async function applyPgReadinessMigrations(
  ddlClient: PgQueryable,
  existingTables: Set<string>,
  runSqlFile: (queryable: PgQueryable, filename: string) => Promise<void> = runPgMigrationFile,
  useAdvisoryLock = true
): Promise<void> {
  let lockAcquired = false;
  try {
    if (useAdvisoryLock) {
      try {
        await ddlClient.query(`SELECT pg_advisory_lock(${PG_SCHEMA_MIGRATION_ADVISORY_LOCK_KEY})`);
        lockAcquired = true;
      } catch {
        // Environments without session advisory lock support rely on concurrent DDL retry below
      }
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const currentReadiness = await evaluatePgReadiness(ddlClient, { scope: '019' });
      if (currentReadiness.ready019) {
        return;
      }
      const row = currentReadiness.row;

      try {
        if (!existingTables.has('users')) await runSqlFile(ddlClient, '001_initial_schema.sql');
        if (!existingTables.has('subscription_plans')) await runSqlFile(ddlClient, '002_saas_subscriptions_licensing.sql');
        if (!existingTables.has('email_otp_codes')) await runSqlFile(ddlClient, '003_email_otp_verification.sql');
        if (!existingTables.has('global_food_catalogue')) await runSqlFile(ddlClient, '004_smart_menu_whitelabel_qr.sql');
        if (!existingTables.has('business_email_contacts')) await runSqlFile(ddlClient, '005_super_admin_email_centre.sql');
        if (!existingTables.has('guest_registrations')) await runSqlFile(ddlClient, '006_hotel_guest_registration.sql');

        if (!row || Number(row.col_cnt) === 0) await runSqlFile(ddlClient, '007_security_hardening_rls_and_docs.sql');
        if (!row || Number(row.rls_cnt) === 0) await runSqlFile(ddlClient, '008_restricted_app_role_and_rls_enforcement.sql');
        if (!row || Number(row.perf_idx_cnt) === 0) await runSqlFile(ddlClient, '009_performance_indexes.sql');
        if (!row || Number(row.integrity_cnt) === 0) await runSqlFile(ddlClient, '010_storage_policies_and_constraints.sql');
        if (!row || Number(row.reg_stage_cnt) === 0) await runSqlFile(ddlClient, '011_registration_idempotency_and_status.sql');
        if (!row || Number(row.deliv_cnt) === 0) await runSqlFile(ddlClient, '012_delivery_riders_eta_tracking.sql');
        if (!row || Number(row.ent_013_cnt) === 0) await runSqlFile(ddlClient, '013_enterprise_hr_housekeeping_procurement_support.sql');
        if (!row || Number(row.rls_014_cnt) === 0) await runSqlFile(ddlClient, '015_rls_complete_and_folio_charges_fix.sql');
        if (!row || Number(row.rate_limit_016_cnt) === 0) await runSqlFile(ddlClient, '016_auth_rate_limit_expiry.sql');
        if (!row || Number(row.trial_017_cnt) === 0) await runSqlFile(ddlClient, '017_seven_day_free_trial.sql');

        // Apply strict RLS policy (018) before service_role privilege revocation (019)
        if (currentReadiness.need018) {
          await runSqlFile(ddlClient, '018_trial_claims_rls_strict_policy.sql');
        }
        if (currentReadiness.need018 || currentReadiness.need019) {
          await runSqlFile(ddlClient, '019_trial_claims_service_role_privilege_hardening.sql');
        }

        const postDiag = await verifyTrialClaimsStrictRls(ddlClient);
        if (!postDiag.valid) {
          throw new Error(
            `Database readiness check failed for public.trial_claims strict RLS: ${postDiag.reasons.join(' ')}`
          );
        }
        return;
      } catch (err) {
        if (attempt === 0 && isPgConcurrentDdlError(err)) {
          await ddlClient.query('ROLLBACK').catch(() => {});
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (lockAcquired) {
      await ddlClient.query(`SELECT pg_advisory_unlock(${PG_SCHEMA_MIGRATION_ADVISORY_LOCK_KEY})`).catch(() => {});
    }
  }
}

export function isRestrictedPgRoleEnforced(): boolean {
  const explicitlyEnabled = String(process.env.ENFORCE_RESTRICTED_DB_ROLE || '').trim().toLowerCase() === 'true';
  const productionDeployment = process.env.NODE_ENV === 'production' && Boolean(process.env.VERCEL);
  return explicitlyEnabled || productionDeployment;
}

export function validateRestrictedRuntimeDatabaseUrl(
  databaseUrl = process.env.DATABASE_URL,
  supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
): void {
  if (!isRestrictedPgRoleEnforced()) return;

  let database: URL;
  let supabase: URL;
  try {
    if (!databaseUrl || !supabaseUrl) throw new Error();
    database = new URL(databaseUrl);
    supabase = new URL(supabaseUrl);
  } catch {
    throw new Error(
      'RESTRICTED_DB_CONNECTION_VIOLATION: Production requires a valid DATABASE_URL and NEXT_PUBLIC_SUPABASE_URL.'
    );
  }

  const projectRef = supabase.hostname.endsWith('.supabase.co')
    ? supabase.hostname.slice(0, -'.supabase.co'.length)
    : '';
  const expectedLogin = projectRef ? `hos_app_pool.${projectRef}` : '';
  let login = '';
  try {
    login = decodeURIComponent(database.username).split(':', 1)[0];
  } catch {
    login = '';
  }
  if (
    !['postgres:', 'postgresql:'].includes(database.protocol) ||
    !database.hostname.endsWith('.pooler.supabase.com') ||
    database.port !== '6543' ||
    database.pathname !== '/postgres' ||
    !database.password ||
    !expectedLogin ||
    login !== expectedLogin
  ) {
    throw new Error(
      'RESTRICTED_DB_CONNECTION_VIOLATION: Production DATABASE_URL must use the project-matched hos_app_pool login through Supavisor transaction pooling on port 6543.'
    );
  }
}

export async function inspectPgRuntimeRole(queryable: PgQueryable): Promise<PgRuntimeRoleDiagnostic> {
  const res = await queryable.query(
    `SELECT
       current_user::text AS current_user,
       session_user::text AS session_user,
       r.rolname::text AS role_name,
       r.rolsuper AS is_superuser,
       r.rolbypassrls AS has_bypass_rls,
       r.rolcreatedb AS can_create_db,
       r.rolcreaterole AS can_create_role,
       r.rolinherit AS inherit_enabled,
       pg_has_role(current_user, 'hospitality_rls_enforced', 'MEMBER') AS member_of_rls_role,
       pg_has_role(current_user, 'hospitality_rls_enforced', 'SET') AS can_set_rls_role,
       EXISTS (
         SELECT 1
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relkind IN ('r', 'p')
           AND c.relowner = r.oid
       ) AS owns_public_tables
     FROM pg_roles r
     WHERE r.rolname = current_user
     LIMIT 1`
  );
  const row = res.rows[0] || {};
  const roleName = String(row.role_name || row.current_user || '');
  const currentUser = String(row.current_user || roleName);
  const sessionUser = String(row.session_user || roleName);
  const isSuperuser = Boolean(row.is_superuser);
  const hasBypassRls = Boolean(row.has_bypass_rls);
  const canCreateDb = Boolean(row.can_create_db);
  const canCreateRole = Boolean(row.can_create_role);
  const inheritEnabled = row.inherit_enabled !== false;
  const memberOfRlsRole = Boolean(row.member_of_rls_role);
  const canSetRlsRole = Boolean(row.can_set_rls_role);
  const ownsPublicTables = Boolean(row.owns_public_tables);

  const reasons: string[] = [];
  if (roleName !== 'hos_app_pool') {
    reasons.push(`Expected runtime role hos_app_pool, connected as ${roleName || 'unknown'}.`);
  }
  if (sessionUser !== 'hos_app_pool') {
    reasons.push('Database connection must authenticate directly as hos_app_pool.');
  }
  if (roleName === 'postgres') {
    reasons.push('Runtime pool is connected as privileged postgres role.');
  }
  if (isSuperuser) {
    reasons.push('Runtime role has SUPERUSER privilege.');
  }
  if (hasBypassRls) {
    reasons.push('Runtime role has BYPASSRLS privilege.');
  }
  if (canCreateDb || canCreateRole) {
    reasons.push('Runtime role must have NOCREATEDB and NOCREATEROLE.');
  }
  if (inheritEnabled) {
    reasons.push('Runtime role should have NOINHERIT so ambient pool queries stay constrained outside transactions.');
  }
  if (!memberOfRlsRole) {
    reasons.push('Runtime role is not a member of hospitality_rls_enforced.');
  }
  if (!canSetRlsRole) {
    reasons.push('Runtime role cannot SET ROLE hospitality_rls_enforced.');
  }
  if (ownsPublicTables) {
    reasons.push('Runtime role must not own public tables.');
  }

  return {
    dialect: 'postgres',
    roleName,
    currentUser,
    sessionUser,
    isSuperuser,
    hasBypassRls,
    canCreateDb,
    canCreateRole,
    inheritEnabled,
    memberOfRlsRole,
    canSetRlsRole,
    ownsPublicTables,
    expectedRole: 'hos_app_pool',
    restrictedRuntimeCompliant: reasons.length === 0,
    enforcementMode: isRestrictedPgRoleEnforced() ? 'strict_enforced' : 'advisory',
    reasons,
  };
}

export async function getPgRuntimeRoleDiagnostic(): Promise<PgRuntimeRoleDiagnostic> {
  if (useSqlite()) {
    return {
      dialect: 'sqlite',
      roleName: 'sqlite_local',
      currentUser: 'sqlite_local',
      sessionUser: 'sqlite_local',
      isSuperuser: false,
      hasBypassRls: false,
      canCreateDb: false,
      canCreateRole: false,
      inheritEnabled: false,
      memberOfRlsRole: false,
      canSetRlsRole: false,
      ownsPublicTables: false,
      expectedRole: 'hos_app_pool',
      restrictedRuntimeCompliant: true,
      enforcementMode: isRestrictedPgRoleEnforced() ? 'strict_enforced' : 'advisory',
      reasons: [],
    };
  }
  const pool = getPgPool();
  return inspectPgRuntimeRole(pool);
}

async function ensurePgReady(pool: Pool): Promise<void> {
  if (!globalForDb.__hospitalityPgReady) {
    globalForDb.__hospitalityPgReady = (async () => {
      try {
      const roleDiag = await inspectPgRuntimeRole(pool);
      if (!roleDiag.restrictedRuntimeCompliant) {
        const summary = roleDiag.reasons.join(' ');
        if (isRestrictedPgRoleEnforced()) {
          throw new Error(`RESTRICTED_DB_ROLE_VIOLATION: ${summary}`);
        }
        console.warn(`[DB Security Advisory] ${summary}`);
      }

      let readiness: PgReadinessEvaluation;
      if (roleDiag.roleName === 'hos_app_pool' && roleDiag.memberOfRlsRole) {
        const metaClient = await acquirePgClient(pool);
        let destroyMeta = false;
        try {
          await metaClient.query('BEGIN READ ONLY');
          await metaClient.query('SET LOCAL ROLE hospitality_rls_enforced');
          readiness = await evaluatePgReadiness(metaClient);
          await metaClient.query('COMMIT');
        } catch (err) {
          if (isTransientPgConnectError(err)) destroyMeta = true;
          await metaClient.query('ROLLBACK').catch(() => { destroyMeta = true; });
          throw err;
        } finally {
          metaClient.release(destroyMeta);
        }
      } else {
        readiness = await evaluatePgReadiness(pool);
      }

      if (readiness.ready) {
        return;
      }

      if (roleDiag.roleName === 'hos_app_pool' || isRestrictedPgRoleEnforced()) {
        const preview = readiness.reasons.slice(0, 6).join(' ');
        const extra = readiness.reasons.length > 6 ? ` (+${readiness.reasons.length - 6} more)` : '';
        throw new Error(
          `SCHEMA_READINESS_VIOLATION: Database schema readiness check failed (incomplete schema through Migration 033): ${preview}${extra} Apply the reviewed migrations through the separate authorized migration workflow before starting runtime.`
        );
      }

      if (readiness.ready019 && readiness.extendedSchemaDiag && !readiness.extendedSchemaDiag.valid) {
        console.warn(
          `[DB Schema Advisory] Migrations 020-033 incomplete: ${readiness.extendedSchemaDiag.reasons.slice(0, 4).join(' ')}`
        );
        return;
      }

      if (isRestrictedPgRoleEnforced()) {
        throw new Error('SCHEMA_READINESS_VIOLATION: Production runtime cannot apply database migrations.');
      }

      const existingTables = new Set<string>(
        (
          await pool.query(
            `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN (
               'users','subscription_plans','email_otp_codes','global_food_catalogue','business_email_contacts','guest_registrations'
             )`
          )
        ).rows.map((r: { table_name: string }) => r.table_name)
      );

      const migrationConn = (process.env.DIRECT_URL || process.env.DATABASE_URL || '').trim();
      const useDirectForDdl = Boolean(migrationConn && migrationConn !== process.env.DATABASE_URL?.trim());
      const ddlPool = useDirectForDdl
        ? new Pool({
            connectionString: migrationConn,
            max: 2,
            connectionTimeoutMillis: 15000,
            ssl:
              (migrationConn.includes('localhost') || migrationConn.includes('127.0.0.1')) &&
              !migrationConn.includes('sslmode=require')
                ? undefined
                : { rejectUnauthorized: false },
          })
        : pool;

      let ddlClient: PoolClient | undefined;
      let destroyDdlClient = false;
      try {
        ddlClient = await acquirePgClient(ddlPool);
        await applyPgReadinessMigrations(ddlClient, existingTables, runPgMigrationFile, useDirectForDdl);
      } catch (err) {
        if (isTransientPgConnectError(err)) destroyDdlClient = true;
        throw err;
      } finally {
        if (ddlClient) {
          ddlClient.release(destroyDdlClient);
        }
        if (useDirectForDdl) {
          await ddlPool.end().catch(() => {});
        }
      }
      } catch (err) {
        globalForDb.__hospitalityPgReady = undefined;
        throw err;
      }
    })();
  }
  return globalForDb.__hospitalityPgReady;
}

export async function getDb(): Promise<DbClient> {
  if (useSqlite()) {
    return createSqliteClient(getSqliteInstance());
  }
  const pool = getPgPool();
  await ensurePgReady(pool);
  return createPgClient(pool, true);
}

function isTransientPgConnectError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('connection timeout') ||
    msg.includes('connection terminated') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset')
  );
}

async function acquirePgClient(pool: Pool): Promise<PoolClient> {
  try {
    return await pool.connect();
  } catch (err) {
    if (isTransientPgConnectError(err)) {
      await new Promise((r) => setTimeout(r, 150));
      return await pool.connect();
    }
    throw err;
  }
}

const sqliteTxStorage = new AsyncLocalStorage<DbClient>();

export async function withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
  if (useSqlite()) {
    const activeSqliteTx = sqliteTxStorage.getStore();
    if (activeSqliteTx) {
      return fn(activeSqliteTx);
    }
    const prev = globalForDb.__hospitalitySqliteTxQueue ?? Promise.resolve();
    const runTx = prev.then(async () => {
      const raw = getSqliteInstance();
      const txClient = createSqliteClient(raw);
      globalForDb.__hospitalitySqliteInTx = true;
      globalForDb.__hospitalitySqlitePostRollback = [];
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = await sqliteTxStorage.run(txClient, () => fn(txClient));
        raw.exec('COMMIT');
        globalForDb.__hospitalitySqliteInTx = false;
        globalForDb.__hospitalitySqlitePostRollback = [];
        return result;
      } catch (err) {
        try {
          raw.exec('ROLLBACK');
        } catch {
          // ignore rollback error if transaction wasn't open
        }
        globalForDb.__hospitalitySqliteInTx = false;
        const postRollback = globalForDb.__hospitalitySqlitePostRollback ?? [];
        globalForDb.__hospitalitySqlitePostRollback = [];
        for (const task of postRollback) {
          try {
            await task(txClient);
          } catch {
            // do not mask original transaction error
          }
        }
        throw err;
      }
    });
    globalForDb.__hospitalitySqliteTxQueue = runTx.catch(() => {});
    return runTx;
  }

  const pool = getPgPool();
  await ensurePgReady(pool);
  const client = await acquirePgClient(pool);
  const txClient = createPgClient(client);
  let destroyConn = false;
  try {
    await client.query('BEGIN');
    const result = await fn(txClient);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    if (isTransientPgConnectError(err)) destroyConn = true;
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyConn = true;
    }
    throw err;
  } finally {
    client.release(destroyConn);
  }
}

/**
 * Executes work inside a database transaction with PostgreSQL transaction-local
 * tenant context (`set_config('app.current_business_id', $1, true)`), equivalent
 * to `SET LOCAL app.current_business_id`. Because `is_local = true` scopes the
 * setting strictly to this transaction, pooled connections cannot leak tenant
 * context across requests after COMMIT or ROLLBACK.
 */
export async function withTenantTransaction<T>(
  businessId: string,
  fn: (tx: DbClient) => Promise<T>,
  options?: { userId?: string }
): Promise<T> {
  const cleanBusinessId = String(businessId || '').trim();
  const cleanUserId = String(options?.userId || '').trim();
  if (!cleanBusinessId) {
    throw new Error('withTenantTransaction requires a non-empty businessId');
  }

  if (useSqlite()) {
    return withTransaction(fn);
  }

  const pool = getPgPool();
  await ensurePgReady(pool);
  const client = await acquirePgClient(pool);
  const txClient = createPgClient(client, false, 'tenant');
  let destroyConn = false;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE hospitality_rls_enforced');
    await client.query("SELECT set_config('app.current_business_id', $1, true)", [
      cleanBusinessId,
    ]);
    if (cleanUserId) {
      await client.query("SELECT set_config('app.current_user_id', $1, true)", [cleanUserId]);
    }
    const result = await fn(txClient);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    if (isTransientPgConnectError(err)) destroyConn = true;
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyConn = true;
    }
    throw err;
  } finally {
    client.release(destroyConn);
  }
}

export async function withPlatformAdminTransaction<T>(
  actorUserId: string,
  fn: (tx: DbClient) => Promise<T>
): Promise<T> {
  const cleanActorId = String(actorUserId || '').trim();
  if (!cleanActorId) {
    throw new Error('withPlatformAdminTransaction requires a non-empty actorUserId');
  }

  if (useSqlite()) {
    return withTransaction(fn);
  }

  const pool = getPgPool();
  await ensurePgReady(pool);
  const client = await acquirePgClient(pool);
  const txClient = createPgClient(client, false, 'platform');
  let destroyConn = false;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE hospitality_rls_enforced');
    await client.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    await client.query("SELECT set_config('app.platform_actor_user_id', $1, true)", [cleanActorId]);
    const result = await fn(txClient);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    if (isTransientPgConnectError(err)) destroyConn = true;
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyConn = true;
    }
    throw err;
  } finally {
    client.release(destroyConn);
  }
}

export async function withCustomerTransaction<T>(
  userId: string,
  customerId: string | null | undefined,
  fn: (tx: DbClient) => Promise<T>
): Promise<T> {
  const cleanUserId = String(userId || '').trim();
  if (!cleanUserId) {
    throw new Error('withCustomerTransaction requires a non-empty userId');
  }
  const cleanCustomerId = String(customerId || '').trim();

  if (useSqlite()) {
    return withTransaction(fn);
  }

  const pool = getPgPool();
  await ensurePgReady(pool);
  const client = await acquirePgClient(pool);
  const txClient = createPgClient(client, false, 'customer');
  let destroyConn = false;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE hospitality_rls_enforced');
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [cleanUserId]);
    if (cleanCustomerId) {
      await client.query("SELECT set_config('app.current_customer_id', $1, true)", [cleanCustomerId]);
    }
    const result = await fn(txClient);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    if (isTransientPgConnectError(err)) destroyConn = true;
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyConn = true;
    }
    throw err;
  } finally {
    client.release(destroyConn);
  }
}

export async function withRiderTransaction<T>(
  userId: string,
  riderId: string,
  fn: (tx: DbClient) => Promise<T>
): Promise<T> {
  const cleanUserId = String(userId || '').trim();
  const cleanRiderId = String(riderId || '').trim();
  if (!cleanUserId || !cleanRiderId) {
    throw new Error('withRiderTransaction requires non-empty userId and riderId');
  }

  if (useSqlite()) {
    return withTransaction(fn);
  }

  const pool = getPgPool();
  await ensurePgReady(pool);
  const client = await acquirePgClient(pool);
  const txClient = createPgClient(client, false, 'rider');
  let destroyConn = false;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE hospitality_rls_enforced');
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [cleanUserId]);
    await client.query("SELECT set_config('app.current_rider_id', $1, true)", [cleanRiderId]);
    const result = await fn(txClient);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    if (isTransientPgConnectError(err)) destroyConn = true;
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyConn = true;
    }
    throw err;
  } finally {
    client.release(destroyConn);
  }
}

export async function closeDbForTest(): Promise<void> {
  if (globalForDb.__hospitalitySqlite) {
    try {
      globalForDb.__hospitalitySqlite.close();
    } catch {
      // ignore
    }
    globalForDb.__hospitalitySqlite = undefined;
    globalForDb.__hospitalitySqlitePath = undefined;
    globalForDb.__hospitalitySqliteTxQueue = undefined;
  }
  if (globalForDb.__hospitalityPgPool) {
    await globalForDb.__hospitalityPgPool.end();
    globalForDb.__hospitalityPgPool = undefined;
    globalForDb.__hospitalityPgReady = undefined;
  }
}

export function newId(prefix?: string): string {
  const id = randomUUID().replace(/-/g, '');
  return prefix ? `${prefix}_${id.slice(0, 16)}` : id;
}

export function nowIso(): string {
  return new Date().toISOString();
}
