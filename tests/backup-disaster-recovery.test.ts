import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_PG17_RUNNER_PKG,
  DEFAULT_POSTGRES_BIN,
  assertSafeIsolatedTarget,
  extractAndVerifyHosstor1Archive,
  parseRestoreCliArgs,
  readValidatedHexKey,
  restorePublicSchemaDump,
  runIsolatedRecovery,
  sanitizeDiagnosticMessage,
  startIsolatedPg17Cluster,
  verifyAndDecryptArchive,
} from '../scripts/secure-production-restore.mjs';

const TEMP_ROOTS: string[] = [];

function makeSandboxDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_ROOTS.push(dir);
  return dir;
}

function createEncryptedFixture(
  plaintext: Buffer,
  opts?: {
    label?: string;
    tamperCipherHex?: boolean;
    tamperPlainHex?: boolean;
    tamperTag?: boolean;
    corruptCipherByte?: boolean;
    keyInDir?: string;
  }
) {
  const label = opts?.label || `fixture-${Math.random().toString(36).slice(2, 7)}`;
  const archiveDir = makeSandboxDir('hos-dr-arch-');
  const keyDir = opts?.keyInDir || makeSandboxDir('hos-dr-key-');
  const key = randomBytes(32);
  const keyPath = path.join(keyDir, `${label}.key`);
  fs.writeFileSync(keyPath, `${key.toString('hex')}\n`, { mode: 0o600 });

  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  let ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  let authTag = cipher.getAuthTag();

  const plainSha256 = createHash('sha256').update(plaintext).digest('hex');
  if (opts?.corruptCipherByte) {
    ciphertext = Buffer.from(ciphertext);
    ciphertext[0] = ciphertext[0] ^ 0xff;
  }
  const cipherSha256 = createHash('sha256').update(ciphertext).digest('hex');
  if (opts?.tamperTag) {
    authTag = Buffer.from(authTag);
    authTag[0] = authTag[0] ^ 0xff;
  }

  const archivePath = path.join(archiveDir, `${label}.enc`);
  const manifestPath = path.join(archiveDir, `${label}.manifest.json`);
  fs.writeFileSync(archivePath, ciphertext);
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        algorithm: 'aes-256-gcm',
        ivHex: iv.toString('hex'),
        authTagHex: authTag.toString('hex'),
        ciphertextBytes: ciphertext.length,
        ciphertextSha256: opts?.tamperCipherHex ? '0'.repeat(64) : cipherSha256,
        plaintextBytes: plaintext.length,
        plaintextSha256: opts?.tamperPlainHex ? 'f'.repeat(64) : plainSha256,
        ciphertextFile: archivePath,
        keyReferenceFile: keyPath,
      },
      null,
      2
    )
  );
  key.fill(0);
  return { archiveDir, keyDir, keyPath, archivePath, manifestPath };
}

function buildHosstor1Stream(
  objects: Array<{ bucket: string; name: string; contentType: string; payload: Buffer }>,
  opts?: { corruptTrailerSha?: boolean; overrideObjectCount?: number }
) {
  const frame = (value: unknown) => {
    const body = Buffer.from(JSON.stringify(value), 'utf8');
    const size = Buffer.allocUnsafe(4);
    size.writeUInt32BE(body.length);
    return Buffer.concat([size, body]);
  };

  const parts: Buffer[] = [Buffer.from('HOSSTOR1', 'ascii')];
  const summaries: Array<{
    bucket: string;
    name: string;
    sizeBytes: number;
    sha256: string;
    contentType: string;
  }> = [];

  for (const obj of objects) {
    parts.push(
      frame({
        type: 'object',
        bucket: obj.bucket,
        path: obj.name,
        listedSize: obj.payload.length,
        contentType: obj.contentType,
      })
    );
    parts.push(obj.payload);
    const shaHex = createHash('sha256').update(obj.payload).digest('hex');
    const digestBuf = Buffer.from(shaHex, 'hex');
    if (opts?.corruptTrailerSha) {
      digestBuf[0] ^= 0xff;
    }
    parts.push(digestBuf);
    summaries.push({
      bucket: obj.bucket,
      name: obj.name,
      sizeBytes: obj.payload.length,
      sha256: shaHex,
      contentType: obj.contentType,
    });
  }

  parts.push(frame({ type: 'end', objectCount: opts?.overrideObjectCount ?? objects.length }));
  return { stream: Buffer.concat(parts), summaries };
}

describe('Hospitality OS Automated Backup & Disaster Recovery Tooling', () => {
  afterAll(() => {
    for (const dir of TEMP_ROOTS) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup races
      }
    }
  });

  it('1. Rejects incorrect backup ciphertext and plaintext SHA-256 checksums without modifying archives', () => {
    const payload = Buffer.from('PGDMP-SYNTHETIC-CHECK-PAYLOAD', 'utf8');
    const badCipherFixture = createEncryptedFixture(payload, { tamperCipherHex: true });
    const origBytes = fs.readFileSync(badCipherFixture.archivePath);

    expect(() =>
      verifyAndDecryptArchive({ manifestPath: badCipherFixture.manifestPath })
    ).toThrow(/SHA-256 mismatch/i);
    expect(fs.readFileSync(badCipherFixture.archivePath).equals(origBytes)).toBe(true);

    const badPlainFixture = createEncryptedFixture(payload, { tamperPlainHex: true });
    expect(() =>
      verifyAndDecryptArchive({ manifestPath: badPlainFixture.manifestPath })
    ).toThrow(/plaintext SHA-256 mismatch/i);
  });

  it('2. Rejects invalid, missing, wrong, and in-repo encryption keys without exposing key material', () => {
    const payload = Buffer.from('SECRET-BACKUP-STREAM', 'utf8');
    const validFixture = createEncryptedFixture(payload);

    // Wrong 32-byte hex key fails GCM auth tag check and must never leak key hex
    const wrongKeyDir = makeSandboxDir('hos-dr-wrongkey-');
    const wrongKeyPath = path.join(wrongKeyDir, 'wrong.key');
    const wrongHex = 'ab'.repeat(32);
    fs.writeFileSync(wrongKeyPath, `${wrongHex}\n`, { mode: 0o600 });

    let caughtMsg = '';
    try {
      verifyAndDecryptArchive({
        manifestPath: validFixture.manifestPath,
        keyPathOverride: wrongKeyPath,
      });
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMsg).toMatch(/authentication failed|unable to authenticate/i);
    expect(caughtMsg).not.toContain(wrongHex);

    // Malformed key length/format rejected cleanly
    const malformedKeyPath = path.join(wrongKeyDir, 'badfmt.key');
    fs.writeFileSync(malformedKeyPath, 'not-valid-hex\n', { mode: 0o600 });
    expect(() => readValidatedHexKey(malformedKeyPath)).toThrow(/Invalid recovery key format/i);

    // Missing key rejected
    expect(() => readValidatedHexKey(path.join(wrongKeyDir, 'missing.key'))).toThrow(/missing/i);

    // Key stored inside project repository rejected
    const fakeRepoKey = path.join(process.cwd(), 'scripts', 'illegal.key');
    expect(() =>
      assertSafeIsolatedTarget({ projectRoot: process.cwd(), keyPath: fakeRepoKey })
    ).toThrow(/outside the project repository/i);
  });

  it('3. Rejects corrupted encrypted archives (tampered ciphertext and invalid GCM auth tag)', () => {
    const payload = Buffer.from('PGDMP-CORRUPTION-TEST', 'utf8');
    const corruptedCipher = createEncryptedFixture(payload, { corruptCipherByte: true });
    expect(() =>
      verifyAndDecryptArchive({ manifestPath: corruptedCipher.manifestPath })
    ).toThrow(/authentication failed|SHA-256 mismatch|unable to authenticate/i);

    const badTag = createEncryptedFixture(payload, { tamperTag: true });
    expect(() =>
      verifyAndDecryptArchive({ manifestPath: badTag.manifestPath })
    ).toThrow(/authentication failed|unable to authenticate/i);
  });

  it('4. Rejects missing operator confirmation, non-isolated/production targets, and invalid PostgreSQL dumps', async () => {
    await expect(
      runIsolatedRecovery({
        dbManifestPath: 'nonexistent.manifest.json',
        confirmRecovery: false,
      })
    ).rejects.toThrow(/Explicit operator confirmation/i);

    const noConfirmExit = parseRestoreCliArgs(['--db-manifest', 'x.json']);
    expect(noConfirmExit.confirmRecovery).toBe(false);

    expect(() =>
      assertSafeIsolatedTarget({
        targetHost: 'db.jrrkaausdithhswlwbtt.supabase.co',
      })
    ).toThrow(/non-loopback/i);

    expect(() =>
      assertSafeIsolatedTarget({
        databaseUrl: 'postgresql://postgres.jrrkaausdithhswlwbtt:secret@aws-1.pooler.supabase.com:5432/postgres',
      })
    ).toThrow(/Refusing recovery against production/i);

    // Sanitizer strips secrets/connection URIs
    const sanitized = sanitizeDiagnosticMessage(
      new Error('Failed connecting postgresql://postgres:MySecretPw@host:5432/db key=abcdef')
    );
    expect(sanitized).not.toContain('MySecretPw');
    expect(sanitized).not.toContain('abcdef');

    // Invalid dump passed to pg_restore fails strictly
    const badDumpDir = makeSandboxDir('hos-dr-baddump-');
    const badDumpPath = path.join(badDumpDir, 'not-a-pg-dump.dump');
    fs.writeFileSync(badDumpPath, 'CORRUPTED_NOT_A_CUSTOM_DUMP');
    if (fs.existsSync(path.join(DEFAULT_POSTGRES_BIN, 'pg_restore.exe'))) {
      expect(() =>
        restorePublicSchemaDump({
          dumpFilePath: badDumpPath,
          host: '127.0.0.1',
          port: 59999,
          user: 'postgres',
          password: 'irrelevant',
          database: 'nonexistent_db',
        })
      ).toThrow(/PostgreSQL restoration failed/i);
    }
  });

  it('5. Rejects HOSSTOR1 storage object checksum mismatches and unsafe traversal paths', () => {
    const outDir = makeSandboxDir('hos-dr-store-out-');
    const objA = {
      bucket: 'business-assets-public',
      name: 'assets/logo.jpg',
      contentType: 'image/jpeg',
      payload: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33]),
    };

    // Corrupted trailing SHA-256 digest in stream
    const corruptedStream = buildHosstor1Stream([objA], { corruptTrailerSha: true });
    expect(() =>
      extractAndVerifyHosstor1Archive(
        corruptedStream.stream,
        {
          objectCount: 1,
          objectsByBucket: { 'business-assets-public': 1 },
          objectSummaries: corruptedStream.summaries,
        },
        path.join(outDir, 'bad-stream')
      )
    ).toThrow(/SHA-256 mismatch inside HOSSTOR1 stream/i);

    // Manifest checksum mismatch
    const validStream = buildHosstor1Stream([objA]);
    const mismatchedManifest = {
      objectCount: 1,
      objectsByBucket: { 'business-assets-public': 1 },
      objectSummaries: [{ ...validStream.summaries[0], sha256: 'a'.repeat(64) }],
    };
    expect(() =>
      extractAndVerifyHosstor1Archive(
        validStream.stream,
        mismatchedManifest,
        path.join(outDir, 'bad-manifest')
      )
    ).toThrow(/Storage manifest verification failed/i);

    // Path traversal inside HOSSTOR1 object path
    const traversalObj = {
      bucket: 'private-docs',
      name: '../../outside.txt',
      contentType: 'text/plain',
      payload: Buffer.from('escape'),
    };
    const travStream = buildHosstor1Stream([traversalObj]);
    expect(() =>
      extractAndVerifyHosstor1Archive(
        travStream.stream,
        {
          objectCount: 1,
          objectsByBucket: { 'private-docs': 1 },
          objectSummaries: travStream.summaries,
        },
        path.join(outDir, 'trav')
      )
    ).toThrow(/Unsafe storage object path/i);
  });

  it('6. Isolated PG 17.12 full cycle: detects missing post-restore grants, then verifies repeatable DB + privilege + HOSSTOR1 recovery', async () => {
    const pgDumpBin = path.join(DEFAULT_POSTGRES_BIN, 'pg_dump.exe');
    if (!fs.existsSync(DEFAULT_PG17_RUNNER_PKG) || !fs.existsSync(pgDumpBin)) {
      return;
    }

    // Create a clean source PG 17.12 database seeded with reviewed Migrations 001-031 + UTF-8 data
    const sourceCluster = await startIsolatedPg17Cluster();
    let dbManifestPath = '';
    let stManifestPath = '';
    const backupWork = makeSandboxDir('hos-dr-fullcycle-');
    const keyDir = makeSandboxDir('hos-dr-fullcycle-keys-');

    try {
      await sourceCluster.adminPool.query(
        `CREATE DATABASE hos_src_prod ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`
      );
      const srcPool = new Pool({
        host: sourceCluster.host,
        port: sourceCluster.port,
        user: sourceCluster.user,
        password: sourceCluster.password,
        database: 'hos_src_prod',
      });
      try {
        await srcPool.query(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
              CREATE ROLE hospitality_rls_enforced NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
            END IF;
          END $$;
          CREATE SCHEMA IF NOT EXISTS auth;
          CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
          CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;
        `);

        const migDir = path.join(process.cwd(), 'supabase', 'migrations');
        const migFiles = fs
          .readdirSync(migDir)
          .filter((f) => /^\d+_.*\.sql$/.test(f) && Number(f.slice(0, 3)) <= 31)
          .sort();
        for (const file of migFiles) {
          await srcPool.query(fs.readFileSync(path.join(migDir, file), 'utf8'));
        }

        // Seed representative tenant + archived business + UTF-8 '→' row + audit log row
        await srcPool.query(`
          INSERT INTO users (id, email, full_name, password_hash, portal_type, is_active, email_verified, platform_role)
          VALUES
            ('usr_dr_ceo', 'ceo.dr@example.com', 'DR CEO', 'hash', 'ceo', 1, 1, 'none'),
            ('usr_dr_sa', 'sa.dr@hospitalityos.ng', 'DR SA', 'hash', 'platform_admin', 1, 1, 'super_admin');
          INSERT INTO businesses (id, name, slug, category, status, is_marketplace_published, owner_user_id)
          VALUES
            ('biz_dr_arch', 'Archived Test Hotel', 'archived-test-hotel', 'Hotels', 'archived', 0, 'usr_dr_ceo');
          INSERT INTO branches (id, business_id, name, code, address, city, state, country, status, is_primary)
          VALUES ('br_dr_1', 'biz_dr_arch', 'Main', 'MAIN', '1 Way', 'Lagos', 'Lagos', 'Nigeria', 'active', 1);
          INSERT INTO audit_logs (id, business_id, actor_name, action, entity_type, entity_id, created_at)
          VALUES ('aud_dr_1', 'biz_dr_arch', 'DR CEO', 'utf8_note → archived', 'business', 'biz_dr_arch', NOW());
        `);
      } finally {
        await srcPool.end();
      }

      // Create custom-format pg_dump (--no-owner --no-privileges) just like secure-production-backup.mjs
      const rawDumpPath = path.join(backupWork, 'source.dump');
      const dumpRes = spawnSync(
        pgDumpBin,
        [
          '--no-password',
          '--format=custom',
          '--no-owner',
          '--no-privileges',
          '--compress=6',
          '--host', sourceCluster.host,
          '--port', String(sourceCluster.port),
          '--username', sourceCluster.user,
          '--dbname', 'hos_src_prod',
          '--file', rawDumpPath,
        ],
        {
          env: { ...process.env, PGPASSWORD: sourceCluster.password },
          encoding: 'utf8',
          windowsHide: true,
        }
      );
      expect(dumpRes.status).toBe(0);

      const dumpBytes = fs.readFileSync(rawDumpPath);
      fs.rmSync(rawDumpPath, { force: true });
      const dbEnc = createEncryptedFixture(dumpBytes, { label: 'db', keyInDir: keyDir });
      dbManifestPath = dbEnc.manifestPath;

      // Build matching encrypted HOSSTOR1 Storage archive
      const stObjects = [
        {
          bucket: 'business-assets-public',
          name: 'assets/dr-logo.jpg',
          contentType: 'image/jpeg',
          payload: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]),
        },
        {
          bucket: 'private-docs',
          name: 'tenant-private/biz_dr_arch/kyc/proof.png',
          contentType: 'image/png',
          payload: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        },
      ];
      const builtStorage = buildHosstor1Stream(stObjects);
      const stEnc = createEncryptedFixture(builtStorage.stream, { label: 'storage', keyInDir: keyDir });
      const stManifestObj = JSON.parse(fs.readFileSync(stEnc.manifestPath, 'utf8'));
      stManifestObj.objectCount = stObjects.length;
      stManifestObj.objectsByBucket = { 'business-assets-public': 1, 'private-docs': 1, 'guest-ids-private': 0 };
      stManifestObj.objectSummaries = builtStorage.summaries;
      fs.writeFileSync(stEnc.manifestPath, JSON.stringify(stManifestObj, null, 2));
      stManifestPath = stEnc.manifestPath;
    } finally {
      await sourceCluster.stop();
    }

    const uniqueSandboxPrefix = `hos-dr-t6-${process.pid}-${Date.now()}-`;

    // 6a. Missing privileges check: restoring without privilege recovery MUST fail grant matrix verification
    await expect(
      runIsolatedRecovery({
        dbManifestPath,
        storageManifestPath: stManifestPath,
        confirmRecovery: true,
        restorePrivileges: false,
        sandboxPrefix: uniqueSandboxPrefix,
      })
    ).rejects.toThrow(/role grant matrix verification failed/i);

    // 6b. Repeatable full recovery run #1 and run #2
    const run1 = await runIsolatedRecovery({
      dbManifestPath,
      storageManifestPath: stManifestPath,
      confirmRecovery: true,
      restorePrivileges: true,
      sandboxPrefix: uniqueSandboxPrefix,
    });
    const run2 = await runIsolatedRecovery({
      dbManifestPath,
      storageManifestPath: stManifestPath,
      confirmRecovery: true,
      restorePrivileges: true,
      sandboxPrefix: uniqueSandboxPrefix,
    });

    for (const r of [run1, run2]) {
      expect(r.status).toBe('ISOLATED_RECOVERY_PASS');
      expect(r.storage.ciphertextSha256Verified).toBe(true);
      expect(r.storage.plaintextSha256Verified).toBe(true);
      expect(r.storage.objectCount).toBe(2);
      expect(r.storage.temporaryExtractionCleaned).toBe(true);
      expect(r.database.restoration.encoding).toBe('UTF8');
      expect(r.database.restoration.schema.public_tables).toBeGreaterThanOrEqual(124);
      expect(r.database.restoration.schema.rls_enabled_tables).toBe(
        r.database.restoration.schema.public_tables
      );
      expect(r.database.restoration.schema.force_rls_tables).toBe(
        r.database.restoration.schema.public_tables
      );
      expect(r.database.restoration.schema.public_role_policies).toBe(0);
      expect(r.database.restoration.privileges).toEqual({
        rls_businesses_select: true,
        rls_audit_insert: true,
        rls_audit_update: false,
        rls_audit_delete: false,
        pool_businesses_select: true,
        pool_audit_select: false,
        pub_fn_exec: false,
        pool_fn_exec: true,
      });
      expect(r.database.restoration.roleSwitchVerified).toBe(true);
    }
    expect(run1.database.restoration.totalRows).toBe(run2.database.restoration.totalRows);

    // Ensure no leaked temp recovery sandboxes from this test remain
    const leftovers = fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith(uniqueSandboxPrefix));
    expect(leftovers.length).toBe(0);
  }, 180_000);
});
