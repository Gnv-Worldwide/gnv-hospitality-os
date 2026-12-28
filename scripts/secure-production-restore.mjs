import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export const PRODUCTION_PROJECT_REF = 'jrrkaausdithhswlwbtt';
export const DEFAULT_POSTGRES_BIN = 'C:\\Program Files\\PostgreSQL\\17\\bin';
export const DEFAULT_PG17_RUNNER_PKG =
  'C:\\Users\\Administrator\\.gemini\\antigravity\\brain\\7b823765-b57c-48a7-83e6-b0ff4fdcb728\\scratch\\pg17_runner\\package.json';

const REVIEWED_PRIVILEGE_MIGRATIONS = [
  '028_force_rls_hardening.sql',
  '029_nobypassrls_runtime_role_and_preauth.sql',
  '030_production_rls_policy_parity_and_context_hardening.sql',
  '031_complete_database_rls_and_workflow_security.sql',
];

const APPEND_ONLY_SELECT_INSERT_TABLES = [
  'audit_logs',
  'support_ticket_events',
  'platform_staff_team_transfers',
  'platform_incident_events',
  'platform_health_snapshots',
];

const APPEND_NO_DELETE_TABLES = [
  'business_verification_history',
  'platform_subscription_ledger',
];

export function sanitizeDiagnosticMessage(error) {
  return String(error?.message || error || 'Recovery operation failed')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-connection]')
    .replace(/[0-9a-fA-F]{64}/g, '[redacted-hex64]')
    .replace(/(password|secret|token|key)\s*[:=]\s*\S+/gi, '$1=[redacted]');
}

/**
 * @param {{
 *   projectRoot?: string;
 *   keyPath?: string;
 *   targetHost?: string;
 *   databaseUrl?: string;
 * }} opts
 */
export function assertSafeIsolatedTarget({
  projectRoot = undefined,
  keyPath = undefined,
  targetHost = undefined,
  databaseUrl = undefined,
}) {
  if (keyPath && projectRoot) {
    const resolvedRoot = path.resolve(projectRoot) + path.sep;
    const resolvedKey = path.resolve(keyPath);
    if (resolvedKey.startsWith(resolvedRoot)) {
      throw new Error('Security violation: recovery key must be stored outside the project repository');
    }
  }
  if (targetHost && targetHost !== '127.0.0.1' && targetHost !== 'localhost') {
    throw new Error(`Refusing non-loopback recovery target host: ${targetHost}`);
  }
  if (databaseUrl) {
    const lower = String(databaseUrl).toLowerCase();
    if (
      lower.includes(PRODUCTION_PROJECT_REF) ||
      lower.includes('.supabase.co') ||
      lower.includes('.pooler.supabase.com')
    ) {
      throw new Error('Refusing recovery against production Supabase or remote pooler URL');
    }
  }
}

export function readValidatedHexKey(keyFilePath, { projectRoot = process.cwd() } = {}) {
  if (!keyFilePath || !existsSync(keyFilePath)) {
    throw new Error('Required recovery key file is missing');
  }
  assertSafeIsolatedTarget({ projectRoot, keyPath: keyFilePath });
  const raw = readFileSync(keyFilePath, 'utf8').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error('Invalid recovery key format (expected 32-byte hex)');
  }
  const key = Buffer.from(raw, 'hex');
  if (key.length !== 32) {
    key.fill(0);
    throw new Error('Invalid recovery key length');
  }
  return key;
}

/**
 * @param {{
 *   manifestPath: string;
 *   archivePathOverride?: string;
 *   keyPathOverride?: string;
 *   projectRoot?: string;
 * }} opts
 */
export function verifyAndDecryptArchive({
  manifestPath,
  archivePathOverride = undefined,
  keyPathOverride = undefined,
  projectRoot = process.cwd(),
}) {
  if (!existsSync(manifestPath)) {
    throw new Error(`Backup manifest not found: ${path.basename(manifestPath)}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const archivePath = archivePathOverride || manifest.ciphertextFile;
  const keyPath = keyPathOverride || manifest.keyReferenceFile;

  if (!archivePath || !existsSync(archivePath)) {
    throw new Error(`Encrypted archive not found: ${path.basename(String(archivePath || ''))}`);
  }
  if (manifest.algorithm !== 'aes-256-gcm') {
    throw new Error(`Unsupported cipher algorithm: ${manifest.algorithm}`);
  }
  if (!/^[0-9a-fA-F]{24}$/.test(String(manifest.ivHex || '')) || !/^[0-9a-fA-F]{32}$/.test(String(manifest.authTagHex || ''))) {
    throw new Error('Manifest IV or GCM auth tag metadata is invalid');
  }

  const ciphertext = readFileSync(archivePath);
  const actualCipherSha256 = createHash('sha256').update(ciphertext).digest('hex');
  if (ciphertext.length !== Number(manifest.ciphertextBytes)) {
    throw new Error(
      `Encrypted archive byte-length mismatch: expected ${manifest.ciphertextBytes}, got ${ciphertext.length}`
    );
  }
  const expectedCipherHex = String(manifest.ciphertextSha256 || '').toLowerCase();
  if (
    expectedCipherHex.length !== 64 ||
    !timingSafeEqual(Buffer.from(actualCipherSha256, 'hex'), Buffer.from(expectedCipherHex, 'hex'))
  ) {
    throw new Error(`Encrypted archive SHA-256 mismatch for ${path.basename(archivePath)}`);
  }

  const key = readValidatedHexKey(keyPath, { projectRoot });
  let plaintext;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(manifest.ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(manifest.authTagHex, 'hex'));
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (err) {
    throw new Error(`Archive decryption or GCM authentication failed: ${err?.message || 'invalid key or corrupted ciphertext'}`);
  } finally {
    key.fill(0);
  }

  const actualPlainSha256 = createHash('sha256').update(plaintext).digest('hex');
  if (plaintext.length !== Number(manifest.plaintextBytes)) {
    throw new Error(
      `Decrypted plaintext byte-length mismatch: expected ${manifest.plaintextBytes}, got ${plaintext.length}`
    );
  }
  const expectedPlainHex = String(manifest.plaintextSha256 || '').toLowerCase();
  if (
    expectedPlainHex.length !== 64 ||
    !timingSafeEqual(Buffer.from(actualPlainSha256, 'hex'), Buffer.from(expectedPlainHex, 'hex'))
  ) {
    throw new Error(`Decrypted plaintext SHA-256 mismatch for ${path.basename(archivePath)}`);
  }

  return {
    manifest,
    archivePath,
    plaintext,
    ciphertextSha256: actualCipherSha256,
    plaintextSha256: actualPlainSha256,
  };
}

export function extractAndVerifyHosstor1Archive(plaintextBuffer, manifest, extractDir) {
  if (!Buffer.isBuffer(plaintextBuffer) || plaintextBuffer.length < 8) {
    throw new Error('Invalid HOSSTOR1 stream: archive is too short');
  }
  const magic = plaintextBuffer.subarray(0, 8).toString('ascii');
  if (magic !== 'HOSSTOR1') {
    throw new Error(`Invalid HOSSTOR1 header magic: ${magic}`);
  }

  const resolvedExtractRoot = path.resolve(extractDir);
  mkdirSync(resolvedExtractRoot, { recursive: true });

  let offset = 8;
  const extracted = [];
  let endFrame = null;

  while (offset < plaintextBuffer.length) {
    if (offset + 4 > plaintextBuffer.length) {
      throw new Error('Corrupted HOSSTOR1 stream: truncated frame header size');
    }
    const headerLength = plaintextBuffer.readUInt32BE(offset);
    offset += 4;
    if (headerLength <= 0 || offset + headerLength > plaintextBuffer.length) {
      throw new Error('Corrupted HOSSTOR1 stream: truncated or invalid frame header');
    }
    const header = JSON.parse(plaintextBuffer.subarray(offset, offset + headerLength).toString('utf8'));
    offset += headerLength;

    if (header.type === 'end') {
      endFrame = header;
      break;
    }
    if (header.type !== 'object') {
      throw new Error(`Unsupported HOSSTOR1 frame type: ${header.type}`);
    }

    const sizeBytes = Number(header.listedSize);
    if (!Number.isInteger(sizeBytes) || sizeBytes < 0 || offset + sizeBytes + 32 > plaintextBuffer.length) {
      throw new Error(`Corrupted HOSSTOR1 object payload for ${header.bucket}/${header.path}`);
    }

    const payload = plaintextBuffer.subarray(offset, offset + sizeBytes);
    offset += sizeBytes;
    const embeddedShaHex = plaintextBuffer.subarray(offset, offset + 32).toString('hex');
    offset += 32;

    const actualShaHex = createHash('sha256').update(payload).digest('hex');
    if (actualShaHex !== embeddedShaHex) {
      throw new Error(`Storage object SHA-256 mismatch inside HOSSTOR1 stream: ${header.bucket}/${header.path}`);
    }

    const rawSegments = [String(header.bucket || ''), ...String(header.path || '').split('/')];
    if (rawSegments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\\'))) {
      throw new Error(`Unsafe storage object path in HOSSTOR1 archive: ${header.bucket}/${header.path}`);
    }
    const targetPath = path.resolve(resolvedExtractRoot, ...rawSegments);
    if (!targetPath.startsWith(resolvedExtractRoot + path.sep)) {
      throw new Error(`Path traversal rejected for storage object: ${header.bucket}/${header.path}`);
    }
    if (existsSync(targetPath)) {
      throw new Error(`Refusing to overwrite extracted file: ${header.bucket}/${header.path}`);
    }

    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, payload, { flag: 'wx', mode: 0o600 });

    const writtenSha256 = createHash('sha256').update(readFileSync(targetPath)).digest('hex');
    const writtenSize = statSync(targetPath).size;
    extracted.push({
      bucket: header.bucket,
      name: header.path,
      sizeBytes: writtenSize,
      contentType: header.contentType || '',
      sha256: writtenSha256,
      extractedPath: targetPath,
    });
  }

  if (!endFrame || Number(endFrame.objectCount) !== extracted.length) {
    throw new Error('Missing or mismatched HOSSTOR1 end frame');
  }
  if (offset !== plaintextBuffer.length) {
    throw new Error(`Unexpected trailing bytes after HOSSTOR1 end frame (${plaintextBuffer.length - offset})`);
  }

  const summaries = Array.isArray(manifest?.objectSummaries) ? manifest.objectSummaries : [];
  if (Number(manifest?.objectCount) !== extracted.length || summaries.length !== extracted.length) {
    throw new Error(`Storage object count mismatch: manifest=${manifest?.objectCount}, extracted=${extracted.length}`);
  }

  for (let i = 0; i < summaries.length; i++) {
    const expected = summaries[i];
    const actual = extracted[i];
    if (
      actual.bucket !== expected.bucket ||
      actual.name !== expected.name ||
      actual.sizeBytes !== Number(expected.sizeBytes) ||
      actual.contentType !== String(expected.contentType || '') ||
      actual.sha256 !== String(expected.sha256 || '').toLowerCase()
    ) {
      throw new Error(`Storage manifest verification failed at ${expected.bucket}/${expected.name}`);
    }
  }

  return {
    magic,
    objectCount: extracted.length,
    buckets: manifest.objectsByBucket || {},
    extracted,
  };
}

export function inspectPgBackupToc(dumpFilePath, { postgresBin = DEFAULT_POSTGRES_BIN } = {}) {
  const pgRestore = path.join(postgresBin, process.platform === 'win32' ? 'pg_restore.exe' : 'pg_restore');
  if (!existsSync(pgRestore)) {
    throw new Error(`pg_restore binary not found in ${postgresBin}`);
  }
  const result = spawnSync(pgRestore, ['--list', dumpFilePath], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`pg_restore --list failed (exit ${result.status}): ${sanitizeDiagnosticMessage(result.stderr)}`);
  }

  const items = result.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith(';'));
  const schemaCounts = {};
  const typeCounts = {};
  for (const line of items) {
    const match = line.match(/^\d+;\s+\d+\s+\d+\s+([A-Z ]+?)\s+(\S+)\s+/);
    if (match) {
      const typ = match[1].trim();
      const sch = match[2];
      typeCounts[typ] = (typeCounts[typ] || 0) + 1;
      schemaCounts[sch] = (schemaCounts[sch] || 0) + 1;
    }
  }
  return { totalItems: items.length, schemaCounts, typeCounts };
}

function assertSafeDbIdentifier(name) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(name)) {
    throw new Error(`Unsafe PostgreSQL database identifier: ${name}`);
  }
}

export async function createIsolatedUtf8Database(adminPool, dbName) {
  assertSafeDbIdentifier(dbName);
  await adminPool.query(
    `CREATE DATABASE "${dbName}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`
  );
}

export async function provisionIsolatedBaselineRoles(dbPool) {
  await dbPool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN NOSUPERUSER BYPASSRLS;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
        CREATE ROLE hospitality_rls_enforced NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hos_app_pool') THEN
        CREATE ROLE hos_app_pool LOGIN PASSWORD 'hos_app_isolated_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
      ELSE
        ALTER ROLE hos_app_pool WITH LOGIN PASSWORD 'hos_app_isolated_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
      END IF;
      GRANT hospitality_rls_enforced TO hos_app_pool;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;
  `);
}

export function restorePublicSchemaDump({
  dumpFilePath,
  host,
  port,
  user,
  password,
  database,
  postgresBin = DEFAULT_POSTGRES_BIN,
}) {
  assertSafeIsolatedTarget({ targetHost: host });
  assertSafeDbIdentifier(database);
  const pgRestore = path.join(postgresBin, process.platform === 'win32' ? 'pg_restore.exe' : 'pg_restore');
  if (!existsSync(pgRestore)) {
    throw new Error(`pg_restore binary not found in ${postgresBin}`);
  }
  const result = spawnSync(
    pgRestore,
    [
      '--no-owner',
      '--no-privileges',
      '--schema=public',
      '--exit-on-error',
      '--host', host,
      '--port', String(port),
      '--username', user,
      '--dbname', database,
      dumpFilePath,
    ],
    {
      env: { ...process.env, PGPASSWORD: password },
      encoding: 'utf8',
      windowsHide: true,
    }
  );
  if (result.status !== 0) {
    throw new Error(
      `PostgreSQL restoration failed (exit ${result.status}): ${sanitizeDiagnosticMessage(result.stderr || result.stdout)}`
    );
  }
  return { exitCode: result.status, stderr: (result.stderr || '').trim() };
}

/**
 * Explicitly restores least-privilege roles, memberships, schema/table grants,
 * append-only immutability restrictions, and SECURITY DEFINER function ACLs from
 * reviewed repository migrations rather than trusting arbitrary SQL dump ACLs.
 */
export async function applyPostRestorePrivileges(
  dbPool,
  { migrationsDir = path.join(process.cwd(), 'supabase', 'migrations') } = {}
) {
  await provisionIsolatedBaselineRoles(dbPool);

  // 1) Strip ambient PUBLIC / Supabase API role privileges before granting reviewed allow-lists
  await dbPool.query(`
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    REVOKE CREATE ON SCHEMA public FROM hospitality_rls_enforced, hos_app_pool;
    REVOKE ALL ON SCHEMA public FROM PUBLIC;
    REVOKE ALL ON SCHEMA public FROM hos_app_pool;
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM hos_app_pool;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM hos_app_pool;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM hos_app_pool;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
        REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
        REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON ALL TABLES IN SCHEMA public FROM authenticated;
        REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM authenticated;
        REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM authenticated;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        REVOKE ALL ON ALL TABLES IN SCHEMA public FROM service_role;
        REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM service_role;
        REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM service_role;
      END IF;
    END $$;

    GRANT USAGE ON SCHEMA public TO hospitality_rls_enforced, hos_app_pool;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hospitality_rls_enforced;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO hospitality_rls_enforced;
  `);

  // 2) Re-apply reviewed idempotent security & grant hardening migrations 028-031
  const appliedMigrations = [];
  for (const file of REVIEWED_PRIVILEGE_MIGRATIONS) {
    const fullPath = path.join(migrationsDir, file);
    if (!existsSync(fullPath)) {
      throw new Error(`Reviewed security migration file missing: ${file}`);
    }
    const sql = readFileSync(fullPath, 'utf8');
    await dbPool.query(sql);
    appliedMigrations.push(file);
  }

  // 3) Re-apply append-only / non-deletable table restrictions from reviewed Migrations 020-027
  for (const tbl of APPEND_ONLY_SELECT_INSERT_TABLES) {
    assertSafeDbIdentifier(tbl);
    await dbPool.query(`
      DO $$
      BEGIN
        IF to_regclass('public.${tbl}') IS NOT NULL THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public."${tbl}" FROM hospitality_rls_enforced;
          GRANT SELECT, INSERT ON TABLE public."${tbl}" TO hospitality_rls_enforced;
        END IF;
      END $$;
    `);
  }
  for (const tbl of APPEND_NO_DELETE_TABLES) {
    assertSafeDbIdentifier(tbl);
    await dbPool.query(`
      DO $$
      BEGIN
        IF to_regclass('public.${tbl}') IS NOT NULL THEN
          REVOKE DELETE, TRUNCATE ON TABLE public."${tbl}" FROM hospitality_rls_enforced;
          GRANT SELECT, INSERT, UPDATE ON TABLE public."${tbl}" TO hospitality_rls_enforced;
        END IF;
      END $$;
    `);
  }

  return { appliedMigrations };
}

export async function verifyRestoredDatabase({
  dbPool,
  host,
  port,
  database,
  requireSchema032 = false,
}) {
  const schemaRes = await dbPool.query(`
    SELECT
      (SELECT COUNT(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r') AS public_tables,
      (SELECT COUNT(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity) AS rls_enabled_tables,
      (SELECT COUNT(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relforcerowsecurity) AS force_rls_tables,
      (SELECT COUNT(*)::int FROM pg_indexes WHERE schemaname = 'public') AS public_indexes,
      (SELECT COUNT(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype = 'p') AS primary_keys,
      (SELECT COUNT(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype = 'f') AS foreign_keys,
      (SELECT COUNT(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype = 'u') AS unique_constraints,
      (SELECT COUNT(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype = 'c') AS check_constraints,
      (SELECT COUNT(*)::int FROM pg_policies WHERE schemaname = 'public') AS rls_policies,
      (SELECT COUNT(*)::int FROM pg_policies WHERE schemaname = 'public' AND 'public' = ANY(roles)) AS public_role_policies,
      (SELECT COUNT(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND NOT t.tgisinternal) AS triggers,
      (SELECT COUNT(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public') AS public_functions
  `);
  const schema = schemaRes.rows[0];
  if (schema.public_tables === 0) {
    throw new Error('Verification failed: zero public tables found after restore');
  }
  if (schema.rls_enabled_tables !== schema.public_tables || schema.force_rls_tables !== schema.public_tables) {
    throw new Error(
      `RLS enforcement incomplete: tables=${schema.public_tables}, rls=${schema.rls_enabled_tables}, force_rls=${schema.force_rls_tables}`
    );
  }
  if (schema.public_role_policies !== 0) {
    throw new Error(`Unsafe {public} RLS policies present: ${schema.public_role_policies}`);
  }

  // Verify role security attributes (NOSUPERUSER, NOBYPASSRLS, NOINHERIT) and zero PUBLIC table grants
  const rolesRes = await dbPool.query(`
    SELECT rolname, rolsuper, rolbypassrls, rolinherit, rolcanlogin
    FROM pg_roles
    WHERE rolname IN ('hospitality_rls_enforced', 'hos_app_pool')
    ORDER BY rolname
  `);
  if (rolesRes.rows.length !== 2) {
    throw new Error('Required restricted runtime roles (hos_app_pool, hospitality_rls_enforced) are missing');
  }
  for (const r of rolesRes.rows) {
    if (r.rolsuper || r.rolbypassrls) {
      throw new Error(`Security invariant failed: role ${r.rolname} has SUPERUSER or BYPASSRLS`);
    }
  }

  const publicGrantsRes = await dbPool.query(`
    SELECT COUNT(*)::int AS cnt
    FROM information_schema.role_table_grants
    WHERE grantee = 'PUBLIC' AND table_schema = 'public'
  `);
  if (publicGrantsRes.rows[0].cnt !== 0) {
    throw new Error(`Unsafe PUBLIC table privileges present: ${publicGrantsRes.rows[0].cnt}`);
  }

  const privRes = await dbPool.query(`
    SELECT
      has_table_privilege('hospitality_rls_enforced', 'public.businesses', 'SELECT') AS rls_businesses_select,
      has_table_privilege('hospitality_rls_enforced', 'public.audit_logs', 'INSERT') AS rls_audit_insert,
      has_table_privilege('hospitality_rls_enforced', 'public.audit_logs', 'UPDATE') AS rls_audit_update,
      has_table_privilege('hospitality_rls_enforced', 'public.audit_logs', 'DELETE') AS rls_audit_delete,
      has_table_privilege('hos_app_pool', 'public.businesses', 'SELECT') AS pool_businesses_select,
      has_table_privilege('hos_app_pool', 'public.audit_logs', 'SELECT') AS pool_audit_select,
      has_function_privilege('public', 'public.auth_lookup_login_user_by_email(text)', 'EXECUTE') AS pub_fn_exec,
      has_function_privilege('hos_app_pool', 'public.auth_lookup_login_user_by_email(text)', 'EXECUTE') AS pool_fn_exec
  `);
  const priv = privRes.rows[0];
  if (
    !priv.rls_businesses_select ||
    !priv.rls_audit_insert ||
    priv.rls_audit_update ||
    priv.rls_audit_delete ||
    !priv.pool_businesses_select ||
    priv.pool_audit_select ||
    priv.pub_fn_exec ||
    !priv.pool_fn_exec
  ) {
    throw new Error(`Post-restore role grant matrix verification failed: ${JSON.stringify(priv)}`);
  }

  if (requireSchema032) {
    const p032 = await dbPool.query(`
      SELECT COUNT(*)::int AS cnt
      FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'notifications' AND policyname = 'customer_self_notifications_insert'
    `);
    if (p032.rows[0].cnt !== 1) {
      throw new Error('Required Migration 032 policy customer_self_notifications_insert missing');
    }
  }

  // Row counts across all restored public tables (non-PII totals only)
  const tableRows = (
    await dbPool.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)
  ).rows;
  let totalRows = 0;
  let nonEmptyTables = 0;
  for (const { tablename } of tableRows) {
    const res = await dbPool.query(`SELECT COUNT(*)::int AS c FROM public."${tablename}"`);
    const cnt = res.rows[0].c;
    totalRows += cnt;
    if (cnt > 0) nonEmptyTables += 1;
  }

  // Verify live restricted runtime pool transaction switch works (hos_app_pool -> SET LOCAL ROLE hospitality_rls_enforced)
  const { Pool } = createRequire(import.meta.url)('pg');
  const appPool = new Pool({
    host,
    port,
    user: 'hos_app_pool',
    password: 'hos_app_isolated_pw',
    database,
  });
  let roleSwitchVerified = false;
  try {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE hospitality_rls_enforced');
      const roleCheck = await c.query(`SELECT current_user AS cur, session_user AS sess`);
      const unscopedUsers = await c.query(`SELECT COUNT(*)::int AS c FROM public.users`);
      if (
        roleCheck.rows[0].cur === 'hospitality_rls_enforced' &&
        roleCheck.rows[0].sess === 'hos_app_pool' &&
        unscopedUsers.rows[0].c === 0
      ) {
        roleSwitchVerified = true;
      }
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  } finally {
    await appPool.end();
  }
  if (!roleSwitchVerified) {
    throw new Error('Restricted runtime role switch or unscoped RLS isolation check failed');
  }

  return {
    schema,
    totalRows,
    nonEmptyTables,
    privileges: priv,
    roles: rolesRes.rows,
    roleSwitchVerified,
  };
}

async function allocateLoopbackPort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function startIsolatedPg17Cluster({
  runnerPkgPath = DEFAULT_PG17_RUNNER_PKG,
  timeoutMs = 60_000,
  workPrefix = 'hos-restore-pg17-',
} = {}) {
  if (!existsSync(runnerPkgPath)) {
    throw new Error('Isolated PostgreSQL 17.12 runner package is unavailable');
  }
  const { Pool } = createRequire(import.meta.url)('pg');
  const port = await allocateLoopbackPort();
  const workDir = mkdtempSync(path.join(os.tmpdir(), workPrefix));
  const dataDir = path.join(workDir, 'data');
  const readyFile = path.join(workDir, 'ready.json');
  const stopFile = path.join(workDir, 'stop.txt');
  const errFile = path.join(workDir, 'err.txt');
  const daemonScript = path.join(workDir, 'daemon.mjs');
  const password = 'pg_isolated_recovery_pw';

  writeFileSync(
    daemonScript,
    `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const req = createRequire(${JSON.stringify(runnerPkgPath)});
const EmbeddedPostgres = req('embedded-postgres').default;
const logs = [];
const pg = new EmbeddedPostgres({
  databaseDir: ${JSON.stringify(dataDir)},
  user: 'postgres',
  password: ${JSON.stringify(password)},
  port: ${port},
  persistent: false,
  onLog: (m) => logs.push(String(m).trim()),
  onError: (e) => logs.push(String(e)),
});
const watchdog = setTimeout(() => process.exit(0), 240_000);
try {
  await pg.initialise();
  await pg.start();
  fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, port: ${port} }));
  while (!fs.existsSync(${JSON.stringify(stopFile)})) {
    await new Promise((r) => setTimeout(r, 150));
  }
} catch (err) {
  const detail = err instanceof Error ? (err.stack || err.message) : String(err ?? 'Unknown PG17 startup failure');
  fs.writeFileSync(${JSON.stringify(errFile)}, detail + '\\n' + logs.slice(-40).join('\\n'));
} finally {
  clearTimeout(watchdog);
  const childPid = pg?.process?.pid;
  try { await Promise.race([pg.stop(), new Promise((r) => setTimeout(r, 3000))]); } catch {}
  if (process.platform === 'win32' && childPid) {
    try { spawnSync('taskkill', ['/pid', String(childPid), '/f', '/t'], { stdio: 'ignore' }); } catch {}
  }
  process.exit(0);
}
`,
    'utf8'
  );

  let daemonPid = null;
  let adminPool = null;
  const stop = async () => {
    if (adminPool) {
      await adminPool.end().catch(() => {});
      adminPool = null;
    }
    try { writeFileSync(stopFile, 'stop'); } catch {}
    if (daemonPid) {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && isPidAlive(daemonPid)) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (isPidAlive(daemonPid) && process.platform === 'win32') {
        try { execFileSync('taskkill', ['/pid', String(daemonPid), '/f', '/t'], { stdio: 'ignore' }); } catch {}
      }
    }
    try { rmSync(workDir, { recursive: true, force: true }); } catch {}
  };

  try {
    if (process.platform === 'win32') {
      execFileSync('runas.exe', ['/trustlevel:0x20000', `"${process.execPath}" "${daemonScript}"`], {
        stdio: 'ignore',
      });
    } else {
      const { spawn } = await import('node:child_process');
      const child = spawn(process.execPath, [daemonScript], { stdio: 'ignore', detached: true });
      daemonPid = child.pid ?? null;
      child.unref();
    }
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(readyFile)) {
      if (existsSync(errFile)) throw new Error(readFileSync(errFile, 'utf8'));
      if (Date.now() > deadline) throw new Error('Timed out booting isolated PostgreSQL 17.12');
      await new Promise((r) => setTimeout(r, 200));
    }
    daemonPid = JSON.parse(readFileSync(readyFile, 'utf8')).pid;
    adminPool = new Pool({
      host: '127.0.0.1',
      port,
      user: 'postgres',
      password,
      database: 'postgres',
    });
    return { host: '127.0.0.1', port, user: 'postgres', password, adminPool, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

/**
 * @param {{
 *   dbManifestPath?: string;
 *   storageManifestPath?: string;
 *   confirmRecovery?: boolean;
 *   verifyOnly?: boolean;
 *   restorePrivileges?: boolean;
 *   postgresBin?: string;
 *   runnerPkgPath?: string;
 *   migrationsDir?: string;
 *   projectRoot?: string;
 *   sandboxPrefix?: string;
 * }} opts
 */
export async function runIsolatedRecovery({
  dbManifestPath = undefined,
  storageManifestPath = undefined,
  confirmRecovery = false,
  verifyOnly = false,
  restorePrivileges = true,
  postgresBin = DEFAULT_POSTGRES_BIN,
  runnerPkgPath = DEFAULT_PG17_RUNNER_PKG,
  migrationsDir = path.join(process.cwd(), 'supabase', 'migrations'),
  projectRoot = process.cwd(),
  sandboxPrefix = 'hos-dr-sandbox-',
}) {
  if (!confirmRecovery) {
    throw new Error('Explicit operator confirmation (--confirm-recovery) is required before running recovery');
  }
  if (!dbManifestPath && !storageManifestPath) {
    throw new Error('At least one of --db-manifest or --storage-manifest is required');
  }

  const workDir = mkdtempSync(path.join(os.tmpdir(), sandboxPrefix));
  /** @type {{ status: string; storage?: any; database?: any }} */
  const result = { status: verifyOnly ? 'VERIFY_ONLY_PASS' : 'ISOLATED_RECOVERY_PASS' };
  let pgCluster = null;

  try {
    if (storageManifestPath) {
      const storageDec = verifyAndDecryptArchive({
        manifestPath: storageManifestPath,
        projectRoot,
      });
      const extractDir = path.join(workDir, 'storage');
      const extracted = extractAndVerifyHosstor1Archive(
        storageDec.plaintext,
        storageDec.manifest,
        extractDir
      );
      result.storage = {
        archive: path.basename(storageDec.archivePath),
        ciphertextSha256Verified: true,
        plaintextSha256Verified: true,
        magic: extracted.magic,
        objectCount: extracted.objectCount,
        buckets: extracted.buckets,
        temporaryExtractionCleaned: true,
      };
    }

    if (dbManifestPath) {
      const dbDec = verifyAndDecryptArchive({
        manifestPath: dbManifestPath,
        projectRoot,
      });
      const dumpPath = path.join(workDir, 'isolated-restore.dump');
      writeFileSync(dumpPath, dbDec.plaintext, { flag: 'wx', mode: 0o600 });
      const toc = inspectPgBackupToc(dumpPath, { postgresBin });

      result.database = {
        archive: path.basename(dbDec.archivePath),
        ciphertextSha256Verified: true,
        plaintextSha256Verified: true,
        tocTotalItems: toc.totalItems,
        tocSchemaCounts: toc.schemaCounts,
      };

      if (!verifyOnly) {
        pgCluster = await startIsolatedPg17Cluster({
          runnerPkgPath,
          workPrefix: `${sandboxPrefix}pg17-`,
        });
        const dbName = 'hos_isolated_recovery';
        await createIsolatedUtf8Database(pgCluster.adminPool, dbName);

        const { Pool } = createRequire(import.meta.url)('pg');
        const targetPool = new Pool({
          host: pgCluster.host,
          port: pgCluster.port,
          user: pgCluster.user,
          password: pgCluster.password,
          database: dbName,
        });
        try {
          await provisionIsolatedBaselineRoles(targetPool);
          restorePublicSchemaDump({
            dumpFilePath: dumpPath,
            host: pgCluster.host,
            port: pgCluster.port,
            user: pgCluster.user,
            password: pgCluster.password,
            database: dbName,
            postgresBin,
          });
          let privilegeReport = null;
          if (restorePrivileges) {
            privilegeReport = await applyPostRestorePrivileges(targetPool, { migrationsDir });
          }
          const verified = await verifyRestoredDatabase({
            dbPool: targetPool,
            host: pgCluster.host,
            port: pgCluster.port,
            database: dbName,
          });
          result.database.restoration = {
            targetDatabase: dbName,
            encoding: 'UTF8',
            schemaRestored: 'public',
            privilegesRestoredFromMigrations: privilegeReport?.appliedMigrations || [],
            ...verified,
          };
        } finally {
          await targetPool.end().catch(() => {});
        }
      }
    }

    return result;
  } finally {
    if (pgCluster) {
      await pgCluster.stop().catch(() => {});
    }
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup races
    }
  }
}

export function parseRestoreCliArgs(argv) {
  const args = {
    dbManifestPath: '',
    storageManifestPath: '',
    confirmRecovery: false,
    verifyOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--db-manifest' && argv[i + 1]) {
      args.dbManifestPath = argv[++i];
    } else if (token === '--storage-manifest' && argv[i + 1]) {
      args.storageManifestPath = argv[++i];
    } else if (token === '--confirm-recovery') {
      args.confirmRecovery = true;
    } else if (token === '--verify-only') {
      args.verifyOnly = true;
    }
  }
  return args;
}

async function cliMain() {
  const parsed = parseRestoreCliArgs(process.argv.slice(2));
  if (!parsed.confirmRecovery || (!parsed.dbManifestPath && !parsed.storageManifestPath)) {
    console.error(
      'Usage: node scripts/secure-production-restore.mjs --confirm-recovery [--verify-only] [--db-manifest <path>] [--storage-manifest <path>]'
    );
    process.exitCode = 2;
    return;
  }
  const output = await runIsolatedRecovery(parsed);
  console.log(JSON.stringify(output, null, 2));
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isEntrypoint) {
  cliMain().catch((error) => {
    console.error(`RESTORE_FAILED: ${sanitizeDiagnosticMessage(error)}`);
    process.exitCode = 1;
  });
}
