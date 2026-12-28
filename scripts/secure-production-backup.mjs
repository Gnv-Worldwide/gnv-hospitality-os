import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const projectRef = 'jrrkaausdithhswlwbtt';
const backupDirectory = 'C:\\Backups\\hospitality-os';
const keyDirectory = path.join(process.env.USERPROFILE || '', '.hospitality-os-keys');
const postgresBin = 'C:\\Program Files\\PostgreSQL\\17\\bin';
const bucketNames = ['business-assets-public', 'private-docs', 'guest-ids-private'];
const root = process.cwd();

function loadEnv(filePath) {
  const values = {};
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

function requireUniquePath(filePath) {
  if (existsSync(filePath)) throw new Error(`Refusing to overwrite existing file: ${path.basename(filePath)}`);
}

function createEncryptedSink(archivePath, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plainHash = createHash('sha256');
  const cipherHash = createHash('sha256');
  const plainCounter = { bytes: 0 };
  const cipherCounter = { bytes: 0 };
  const plainTransform = new Transform({
    transform(chunk, _encoding, callback) {
      plainCounter.bytes += chunk.length;
      plainHash.update(chunk);
      callback(null, chunk);
    },
  });
  const cipherTransform = new Transform({
    transform(chunk, _encoding, callback) {
      cipherCounter.bytes += chunk.length;
      cipherHash.update(chunk);
      callback(null, chunk);
    },
  });
  const output = createWriteStream(archivePath, { flags: 'wx', mode: 0o600 });
  const done = (source) => pipeline(source, plainTransform, cipher, cipherTransform, output);
  return {
    cipher,
    done,
    metadata: () => ({
      algorithm: 'aes-256-gcm',
      ivHex: iv.toString('hex'),
      authTagHex: cipher.getAuthTag().toString('hex'),
      ciphertextBytes: cipherCounter.bytes,
      ciphertextSha256: cipherHash.digest('hex'),
      plaintextBytes: plainCounter.bytes,
      plaintextSha256: plainHash.digest('hex'),
    }),
  };
}

function parseConnectionString(connectionString) {
  const url = new URL(connectionString);
  const user = decodeURIComponent(url.username);
  if (
    url.protocol !== 'postgres:' &&
    url.protocol !== 'postgresql:'
  ) {
    throw new Error('DIRECT_URL must use PostgreSQL');
  }
  if (
    url.port !== '5432' ||
    !user.endsWith(`.${projectRef}`) ||
    !url.hostname.endsWith('.pooler.supabase.com')
  ) {
    throw new Error('DIRECT_URL does not match the approved project DBA endpoint');
  }
  return {
    host: url.hostname,
    port: url.port,
    username: user,
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
  };
}

function timestampTag(date = new Date()) {
  return date.toISOString().replace(/:/g, '-').replace(/\.\d{3}Z$/, 'Z');
}

function writeJsonExclusive(filePath, value) {
  requireUniquePath(filePath);
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

function storageObjectPath(bucket, name) {
  return `${bucket}/${name.split('/').map(encodeURIComponent).join('/')}`;
}

function frame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const size = Buffer.allocUnsafe(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

async function listBucketObjects(url, serviceKey, bucket) {
  const objects = [];
  const pendingPrefixes = [''];
  const visitedPrefixes = new Set();

  while (pendingPrefixes.length) {
    const prefix = pendingPrefixes.shift();
    if (visitedPrefixes.has(prefix)) throw new Error(`Repeated Storage prefix detected in ${bucket}`);
    visitedPrefixes.add(prefix);
    let offset = 0;

    while (true) {
      const response = await fetch(`${url}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
        method: 'POST',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prefix,
          limit: 100,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error(`Storage inventory request failed for ${bucket}: HTTP ${response.status}`);
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error(`Storage inventory response was invalid for ${bucket}`);

      for (const row of rows) {
        if (row.id == null && row.metadata == null) {
          pendingPrefixes.push(`${prefix}${row.name}/`);
        } else {
          objects.push({
            bucket,
            name: `${prefix}${row.name}`,
            listedSize: Number(row.metadata?.size ?? 0),
            contentType: String(row.metadata?.mimetype ?? ''),
            updatedAt: row.updated_at ?? null,
          });
        }
      }

      offset += rows.length;
      if (rows.length < 100) break;
    }
  }

  return objects.sort((a, b) => a.name.localeCompare(b.name));
}

async function* storageArchiveSource(url, serviceKey, objects, records) {
  yield Buffer.from('HOSSTOR1', 'ascii');
  for (const object of objects) {
    yield frame({
      type: 'object',
      bucket: object.bucket,
      path: object.name,
      listedSize: object.listedSize,
      contentType: object.contentType,
    });

    const response = await fetch(
      `${url}/storage/v1/object/${storageObjectPath(object.bucket, object.name)}`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
        signal: AbortSignal.timeout(120_000),
      }
    );
    if (!response.ok || !response.body) {
      throw new Error(`Storage object download failed for ${object.bucket}: HTTP ${response.status}`);
    }

    const hash = createHash('sha256');
    let sizeBytes = 0;
    for await (const chunk of response.body) {
      sizeBytes += chunk.length;
      hash.update(chunk);
      yield chunk;
    }
    const sha256 = hash.digest('hex');
    if (object.listedSize > 0 && sizeBytes !== object.listedSize) {
      throw new Error(`Storage object size changed during backup in ${object.bucket}`);
    }
    yield Buffer.from(sha256, 'hex');
    records.push({
      bucket: object.bucket,
      name: object.name,
      sizeBytes,
      sha256,
      contentType: object.contentType,
      updatedAt: object.updatedAt,
    });
  }
  yield frame({ type: 'end', objectCount: records.length });
}

async function main() {
  if (process.argv[2] !== '--execute') {
    console.log('Usage: node scripts/secure-production-backup.mjs --execute');
    process.exitCode = 2;
    return;
  }
  if (process.platform !== 'win32' || !process.env.USERPROFILE) {
    throw new Error('This backup workflow requires the secured Windows workstation profile');
  }
  const envPath = path.join(root, '.env');
  const values = loadEnv(envPath);
  const supabaseUrl = String(values.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
  const serviceKey = String(values.SUPABASE_SERVICE_ROLE_KEY || '');
  if (!supabaseUrl.startsWith(`https://${projectRef}.supabase.co`) || !serviceKey) {
    throw new Error('The configured Supabase project or Storage credential is unavailable');
  }
  const connection = parseConnectionString(String(values.DIRECT_URL || ''));
  const pgDump = path.join(postgresBin, 'pg_dump.exe');
  if (!existsSync(pgDump)) throw new Error('PostgreSQL 17.12 pg_dump.exe is unavailable');
  if (!existsSync(backupDirectory) || !existsSync(keyDirectory)) {
    throw new Error('Required secured backup or key directory is unavailable');
  }

  const bucketsResponse = await fetch(`${supabaseUrl}/storage/v1/bucket`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!bucketsResponse.ok) throw new Error(`Storage bucket inventory failed: HTTP ${bucketsResponse.status}`);
  const bucketRows = await bucketsResponse.json();
  const actualBuckets = new Set(bucketRows.map((row) => row.name));
  const missingBuckets = bucketNames.filter((name) => !actualBuckets.has(name));
  if (missingBuckets.length) throw new Error(`Required Storage buckets are missing: ${missingBuckets.join(', ')}`);

  const bucketObjects = [];
  for (const bucket of bucketNames) {
    bucketObjects.push(...(await listBucketObjects(supabaseUrl, serviceKey, bucket)));
  }

  const tag = timestampTag();
  const databaseBase = `hos-db-current-prod-${tag}`;
  const storageBase = `hos-storage-current-prod-${tag}`;
  const databaseArchive = path.join(backupDirectory, `${databaseBase}.dump.enc`);
  const databaseManifest = path.join(backupDirectory, `${databaseBase}.manifest.json`);
  const databaseKeyPath = path.join(keyDirectory, `${databaseBase}.key`);
  const storageArchive = path.join(backupDirectory, `${storageBase}.bundle.enc`);
  const storageManifest = path.join(backupDirectory, `${storageBase}.manifest.json`);
  const storageKeyPath = path.join(keyDirectory, `${storageBase}.key`);
  for (const output of [databaseArchive, databaseManifest, databaseKeyPath, storageArchive, storageManifest, storageKeyPath]) {
    requireUniquePath(output);
  }

  const databaseKey = randomBytes(32);
  writeFileSync(databaseKeyPath, `${databaseKey.toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
  const databaseEncryption = createEncryptedSink(databaseArchive, databaseKey);
  const child = spawn(
    pgDump,
    [
      '--no-password',
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      '--compress=6',
      '--host', connection.host,
      '--port', connection.port,
      '--username', connection.username,
      '--dbname', connection.database,
    ],
    {
      env: {
        ...process.env,
        PGPASSWORD: connection.password,
        PGSSLMODE: 'require',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );
  let dumpDiagnostic = '';
  child.stderr.on('data', (chunk) => {
    if (dumpDiagnostic.length < 4096) dumpDiagnostic += chunk.toString();
  });
  const childExit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`pg_dump failed with exit code ${code}`))));
  });
  try {
    await Promise.all([databaseEncryption.done(child.stdout), childExit]);
  } catch (error) {
    child.kill();
    throw error;
  }

  const databaseStats = databaseEncryption.metadata();
  databaseKey.fill(0);
  writeJsonExclusive(databaseManifest, {
    createdAt: new Date().toISOString(),
    projectRef,
    backupType: 'current-production-database',
    pgDumpVersion: '17.12',
    pgDumpFlags: ['--format=custom', '--no-owner', '--no-privileges', '--compress=6'],
    ciphertextFile: databaseArchive,
    keyReferenceFile: databaseKeyPath,
    ...databaseStats,
  });

  const storageKey = randomBytes(32);
  writeFileSync(storageKeyPath, `${storageKey.toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
  const storageEncryption = createEncryptedSink(storageArchive, storageKey);
  const storageRecords = [];
  await storageEncryption.done(storageArchiveSource(supabaseUrl, serviceKey, bucketObjects, storageRecords));
  const storageStats = storageEncryption.metadata();
  storageKey.fill(0);
  const objectsByBucket = Object.fromEntries(
    bucketNames.map((bucket) => [
      bucket,
      storageRecords.filter((record) => record.bucket === bucket).length,
    ])
  );
  writeJsonExclusive(storageManifest, {
    createdAt: new Date().toISOString(),
    projectRef,
    backupType: 'current-production-storage',
    bucketNames,
    objectsByBucket,
    objectCount: storageRecords.length,
    objectSummaries: storageRecords,
    archiveFormat: 'HOSSTOR1 framed stream; each object is followed by its SHA-256 digest',
    ciphertextFile: storageArchive,
    keyReferenceFile: storageKeyPath,
    ...storageStats,
  });

  console.log(JSON.stringify({
    status: 'BACKUP_CREATED',
    database: {
      archive: path.basename(databaseArchive),
      manifest: path.basename(databaseManifest),
      keyStoredSeparately: true,
      ciphertextBytes: databaseStats.ciphertextBytes,
      ciphertextSha256: databaseStats.ciphertextSha256,
      plaintextSha256: databaseStats.plaintextSha256,
    },
    storage: {
      archive: path.basename(storageArchive),
      manifest: path.basename(storageManifest),
      keyStoredSeparately: true,
      objectsByBucket,
      objectCount: storageRecords.length,
      ciphertextBytes: storageStats.ciphertextBytes,
      ciphertextSha256: storageStats.ciphertextSha256,
      plaintextSha256: storageStats.plaintextSha256,
    },
  }));
}

main().catch((error) => {
  const safeMessage = String(error?.message || 'Backup failed')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted connection]')
    .replace(/password|secret|token/gi, '[redacted]');
  console.error(`BACKUP_FAILED: ${safeMessage}`);
  process.exitCode = 1;
});
