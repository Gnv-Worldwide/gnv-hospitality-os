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

function createPgClient(queryable: Pool | PoolClient): DbClient {
  return {
    dialect: 'postgres',
    prepare(sql: string): DbStatement {
      const pgSql = translateSqlForPg(sql);
      return {
        async get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined> {
          const res = await queryable.query(pgSql, normalizePgParams(params));
          return res.rows[0] as T | undefined;
        },
        async all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]> {
          const res = await queryable.query(pgSql, normalizePgParams(params));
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
};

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

  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_payment_configs_business ON payment_provider_configs(business_id, provider);
    CREATE INDEX IF NOT EXISTS idx_bank_accounts_business ON business_bank_accounts(business_id, is_active);
    CREATE INDEX IF NOT EXISTS idx_bank_transfers_business ON bank_transfer_submissions(business_id, status);
    CREATE INDEX IF NOT EXISTS idx_virtual_accounts_business ON virtual_payment_accounts(business_id, transaction_ref);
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
  const pool = new Pool({
    connectionString: connStr,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
    ssl: isLocal && !connStr.includes('sslmode=require') ? undefined : { rejectUnauthorized: false },
  });
  globalForDb.__hospitalityPgPool = pool;
  return pool;
}

async function ensurePgReady(pool: Pool): Promise<void> {
  if (!globalForDb.__hospitalityPgReady) {
    globalForDb.__hospitalityPgReady = (async () => {
      const check = await pool.query(
        "SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'users'"
      );
      if (check.rows.length === 0) {
        const migrationPath = path.resolve(
          process.cwd(),
          'supabase',
          'migrations',
          '001_initial_schema.sql'
        );
        if (fs.existsSync(migrationPath)) {
          const migrationSql = fs.readFileSync(migrationPath, 'utf8');
          await pool.query(migrationSql);
        }
      }

      const subCheck = await pool.query(
        "SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'subscription_plans'"
      );
      if (subCheck.rows.length === 0) {
        const mig002 = path.resolve(
          process.cwd(),
          'supabase',
          'migrations',
          '002_saas_subscriptions_licensing.sql'
        );
        if (fs.existsSync(mig002)) {
          const sql002 = fs.readFileSync(mig002, 'utf8');
          await pool.query(sql002);
        }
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
  return createPgClient(pool);
}

export async function withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
  if (useSqlite()) {
    const prev = globalForDb.__hospitalitySqliteTxQueue ?? Promise.resolve();
    const runTx = prev.then(async () => {
      const raw = getSqliteInstance();
      const txClient = createSqliteClient(raw);
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(txClient);
        raw.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          raw.exec('ROLLBACK');
        } catch {
          // ignore rollback error if transaction wasn't open
        }
        throw err;
      }
    });
    globalForDb.__hospitalitySqliteTxQueue = runTx.catch(() => {});
    return runTx;
  }

  const pool = getPgPool();
  await ensurePgReady(pool);
  const client = await pool.connect();
  const txClient = createPgClient(client);
  try {
    await client.query('BEGIN');
    const result = await fn(txClient);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw err;
  } finally {
    client.release();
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
