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
  prepare(sql: string): DbStatement;
  exec(sql: string): Promise<void>;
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

function createPgClient(queryable: Pool | PoolClient, allowReadRetry = false): DbClient {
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

function useSqlite(): boolean {
  loadDotEnvIfNeeded();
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

function getPgPool(): Pool {
  if (globalForDb.__hospitalityPgPool) {
    return globalForDb.__hospitalityPgPool;
  }
  configurePgTypes();
  const connStr = process.env.DATABASE_URL!;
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
  pool.on('error', () => {
    // Prevent idle pooled Supavisor socket termination from crashing Node workers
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

export interface PgReadinessEvaluation {
  ready: boolean;
  need018: boolean;
  need019: boolean;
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
}

export async function evaluatePgReadiness(queryable: PgQueryable): Promise<PgReadinessEvaluation> {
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
    return {
      ready: strictRlsDiag.valid,
      need018: !strictRlsDiag.valid,
      need019: !strictRlsDiag.valid,
      row,
      strictRlsDiag,
    };
  }

  return {
    ready: false,
    need018,
    need019,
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
      const currentReadiness = await evaluatePgReadiness(ddlClient);
      if (currentReadiness.ready) {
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

async function ensurePgReady(pool: Pool): Promise<void> {
  if (!globalForDb.__hospitalityPgReady) {
    globalForDb.__hospitalityPgReady = (async () => {
      try {
      const readiness = await evaluatePgReadiness(pool);
      if (readiness.ready) {
        return;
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

export async function withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
  if (useSqlite()) {
    const prev = globalForDb.__hospitalitySqliteTxQueue ?? Promise.resolve();
    const runTx = prev.then(async () => {
      const raw = getSqliteInstance();
      const txClient = createSqliteClient(raw);
      globalForDb.__hospitalitySqliteInTx = true;
      globalForDb.__hospitalitySqlitePostRollback = [];
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(txClient);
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
  fn: (tx: DbClient) => Promise<T>
): Promise<T> {
  const cleanBusinessId = String(businessId || '').trim();
  if (!cleanBusinessId) {
    throw new Error('withTenantTransaction requires a non-empty businessId');
  }

  if (useSqlite()) {
    return withTransaction(fn);
  }

  const pool = getPgPool();
  await ensurePgReady(pool);
  const client = await acquirePgClient(pool);
  const txClient = createPgClient(client);
  let destroyConn = false;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE hospitality_rls_enforced');
    await client.query("SELECT set_config('app.current_business_id', $1, true)", [
      cleanBusinessId,
    ]);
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
  const txClient = createPgClient(client);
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
