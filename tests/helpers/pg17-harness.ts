import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { Pool } from 'pg';

export const PG17_RUNNER_DIR =
  'C:\\Users\\Administrator\\.gemini\\antigravity\\brain\\7b823765-b57c-48a7-83e6-b0ff4fdcb728\\scratch\\pg17_runner';
export const PG17_RUNNER_PKG = path.join(PG17_RUNNER_DIR, 'package.json');
export const PG17_TEST_PASSWORD = 'pg_staging_test_pw';

export interface EphemeralPg17Session {
  port: number;
  pool: Pool;
  stop: () => Promise<void>;
}

async function allocateEphemeralPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral TCP port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts an isolated ephemeral PostgreSQL 17.12 instance using an unprivileged
 * Windows trust level (0x20000 via runas.exe) or detached process on POSIX.
 * Allocates a fresh loopback port, captures child stderr diagnostics, and
 * guarantees bounded teardown so aborted runs never leak listening daemons.
 */
export async function startEphemeralPg17(
  prefix: string,
  readyTimeoutMs = 60_000
): Promise<EphemeralPg17Session | null> {
  if (!fs.existsSync(PG17_RUNNER_PKG)) {
    return null;
  }

  const port = await allocateEphemeralPort();
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const workDir = path.join(os.tmpdir(), `${prefix}-${suffix}`);
  const dataDir = path.join(workDir, 'data');
  const readyFile = path.join(workDir, 'ready.json');
  const stopFile = path.join(workDir, 'stop.txt');
  const errFile = path.join(workDir, 'err.txt');
  const daemonScript = path.join(workDir, 'daemon.mjs');
  fs.mkdirSync(workDir, { recursive: true });

  fs.writeFileSync(
    daemonScript,
    `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const req = createRequire(${JSON.stringify(PG17_RUNNER_PKG)});
const EmbeddedPostgres = req('embedded-postgres').default;
const logs = [];
const pushLog = (prefix, chunk) => {
  const line = String(chunk ?? '').trim();
  if (!line) return;
  logs.push(prefix ? \`\${prefix}: \${line}\` : line);
  if (logs.length > 80) logs.shift();
};

const pg = new EmbeddedPostgres({
  databaseDir: ${JSON.stringify(dataDir)},
  user: 'postgres',
  password: ${JSON.stringify(PG17_TEST_PASSWORD)},
  port: ${port},
  persistent: false,
  onLog: (msg) => pushLog('log', msg),
  onError: (err) => pushLog('err', err instanceof Error ? err.stack || err.message : err),
});

let stopRequested = false;
const watchdog = setTimeout(() => { stopRequested = true; }, 180_000);

try {
  await pg.initialise();
  await pg.start();
  fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, port: ${port} }));
  while (!stopRequested && !fs.existsSync(${JSON.stringify(stopFile)})) {
    await new Promise((r) => setTimeout(r, 150));
  }
} catch (err) {
  const detail = err instanceof Error ? (err.stack || err.message) : (err === undefined ? 'EmbeddedPostgres rejected with undefined' : String(err));
  const tail = logs.length ? '\\n--- logs ---\\n' + logs.join('\\n') : '';
  fs.writeFileSync(${JSON.stringify(errFile)}, \`\${detail}\${tail}\`);
} finally {
  clearTimeout(watchdog);
  const childPid = pg?.process?.pid;
  try {
    await Promise.race([pg.stop(), new Promise((r) => setTimeout(r, 3000))]);
  } catch {}
  if (process.platform === 'win32' && childPid) {
    try { spawnSync('taskkill', ['/pid', String(childPid), '/f', '/t'], { stdio: 'ignore' }); } catch {}
  }
  process.exit(0);
}
`,
    'utf8'
  );

  let daemonPid: number | null = null;
  let pool: Pool | null = null;

  const stop = async () => {
    if (pool) {
      await pool.end().catch(() => {});
      pool = null;
    }
    try {
      fs.writeFileSync(stopFile, 'stop');
    } catch {
      // ignore
    }
    if (daemonPid) {
      const waitUntil = Date.now() + 3000;
      while (Date.now() < waitUntil && isProcessAlive(daemonPid)) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (isProcessAlive(daemonPid) && process.platform === 'win32') {
        try {
          execFileSync('taskkill', ['/pid', String(daemonPid), '/f', '/t'], { stdio: 'ignore' });
        } catch {
          // ignore
        }
      }
    } else {
      await new Promise((r) => setTimeout(r, 600));
    }
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup races on Windows
    }
  };

  try {
    if (process.platform === 'win32') {
      execFileSync('runas.exe', ['/trustlevel:0x20000', `"${process.execPath}" "${daemonScript}"`], {
        stdio: 'ignore',
      });
    } else {
      const child = spawn(process.execPath, [daemonScript], { stdio: 'ignore', detached: true });
      daemonPid = child.pid ?? null;
      child.unref();
    }

    const deadline = Date.now() + readyTimeoutMs;
    while (!fs.existsSync(readyFile)) {
      if (fs.existsSync(errFile)) {
        throw new Error(fs.readFileSync(errFile, 'utf8'));
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out starting isolated EmbeddedPostgres 17.12 on port ${port}`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    try {
      const readyMeta = JSON.parse(fs.readFileSync(readyFile, 'utf8')) as { pid?: number };
      if (typeof readyMeta.pid === 'number') {
        daemonPid = readyMeta.pid;
      }
    } catch {
      // ignore malformed ready metadata
    }

    pool = new Pool({
      host: '127.0.0.1',
      port,
      user: 'postgres',
      password: PG17_TEST_PASSWORD,
      database: 'postgres',
    });

    return { port, pool, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
