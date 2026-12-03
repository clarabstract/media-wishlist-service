// One embedded PostgreSQL 18 cluster per test run, started by
// global-setup.ts, and one database per test file. Data and TEMP stay inside
// the package (.data, .tmp). The cluster is stopped with pg_ctl at the end.
import path from 'node:path';
import fs from 'node:fs/promises';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA_ROOT = path.join(PACKAGE_ROOT, '.data');
const TEMP_DIR = path.join(PACKAGE_ROOT, '.tmp');
const INFO_FILE = path.join(DATA_ROOT, 'cluster.json');
const ENV_KEY = 'WISHLIST_TEST_CLUSTER';

/** The logins every test database uses; each one's password is its name. */
export const ROLES = {
  superuser: 'postgres',
  /** Owns the tables, as the migration's login would. */
  owner: 'wishlist_owner',
  /** The service's own login, which owns nothing. */
  service: 'wishlist_service',
} as const;

interface ClusterInfo {
  port: number;
  dataDir: string;
}

type Child = { once(event: 'exit', fn: () => void): void };
let running: { pg: { stop(): Promise<void>; process?: Child }; info: ClusterInfo; pgCtl: string } | undefined;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

function run(command: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

async function pgCtlPath(): Promise<string> {
  const bin = (await import('@embedded-postgres/windows-x64')) as { pg_ctl: string };
  return bin.pg_ctl;
}

const superuserOptions = (port: number, database: string) =>
  ({ host: '127.0.0.1', port, user: ROLES.superuser, password: ROLES.superuser, database, max: 1, onnotice: () => {} }) as const;

/** Stops a cluster an earlier, crashed run left behind, and removes its data. */
async function cleanEarlierRuns(pgCtl: string): Promise<void> {
  const entries = await fs.readdir(DATA_ROOT, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('run-')) continue;
    const dir = path.join(DATA_ROOT, entry.name);
    if (await fs.stat(path.join(dir, 'postmaster.pid')).then(() => true, () => false)) {
      await run(pgCtl, ['stop', '-D', dir, '-m', 'immediate', '-w', '-t', '30']);
    }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

export async function startCluster(): Promise<void> {
  await fs.mkdir(DATA_ROOT, { recursive: true });
  await fs.mkdir(TEMP_DIR, { recursive: true });
  // embedded-postgres writes a password file to os.tmpdir() during initdb.
  process.env.TEMP = TEMP_DIR;
  process.env.TMP = TEMP_DIR;
  const pgCtl = await pgCtlPath();
  await cleanEarlierRuns(pgCtl);

  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const port = await freePort();
  const dataDir = path.join(DATA_ROOT, `run-${Date.now()}`);
  const logs: string[] = [];
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: ROLES.superuser,
    password: ROLES.superuser,
    authMethod: 'scram-sha-256',
    persistent: true,
    initdbFlags: ['--encoding=UTF8', '--no-sync'],
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'max_connections=100'],
    onLog: (m: unknown) => logs.push(String(m)),
    onError: (m: unknown) => logs.push(`[error] ${String(m)}`),
  });
  try {
    await pg.initialise();
    await pg.start();
  } catch (error) {
    console.error(logs.join('\n'));
    throw error;
  }
  const su = postgres(superuserOptions(port, 'postgres'));
  try {
    await su.unsafe(`
      CREATE ROLE ${ROLES.owner} LOGIN PASSWORD '${ROLES.owner}' NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE ${ROLES.service} LOGIN PASSWORD '${ROLES.service}' NOSUPERUSER NOBYPASSRLS;
    `);
  } finally {
    await su.end();
  }
  const info = { port, dataDir };
  running = { pg: pg as never, info, pgCtl };
  await fs.writeFile(INFO_FILE, JSON.stringify(info));
  process.env[ENV_KEY] = JSON.stringify(info);
}

/** Stops the cluster with the bundled pg_ctl (embedded-postgres' own stop() is taskkill /f). */
export async function stopCluster(): Promise<void> {
  if (!running) return;
  const { pg, info, pgCtl } = running;
  running = undefined;
  const child = pg.process;
  const exited = child ? new Promise<void>((resolve) => child.once('exit', resolve)) : Promise.resolve();
  const result = await run(pgCtl, ['stop', '-D', info.dataDir, '-m', 'fast', '-w', '-t', '30']);
  if (result.code !== 0) {
    console.error(`pg_ctl stop failed (${result.code}): ${result.out}`);
    await pg.stop();
  }
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  await fs.rm(info.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  await fs.rm(INFO_FILE, { force: true });
}

async function clusterInfo(): Promise<ClusterInfo> {
  const fromEnv = process.env[ENV_KEY];
  if (fromEnv) return JSON.parse(fromEnv) as ClusterInfo;
  const fromFile = await fs.readFile(INFO_FILE, 'utf8').catch(() => undefined);
  if (fromFile) return JSON.parse(fromFile) as ClusterInfo;
  throw new Error('No test cluster: run the database tests through `npm test`, which starts one');
}

export interface TestDatabase {
  name: string;
  /** A postgres:// URL for `role` in this database. */
  url(role: string): string;
  /** A pool logged in as `role`, ended by drop(). */
  connect(role: string, options?: postgres.Options<Record<string, postgres.PostgresType>>): postgres.Sql;
  drop(): Promise<void>;
}

let counter = 0;

/** A fresh, empty database owned by the table owner. */
export async function createTestDatabase(label: string): Promise<TestDatabase> {
  const { port } = await clusterInfo();
  const name = `${label}_${process.pid}_${++counter}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const admin = postgres(superuserOptions(port, 'postgres'));
  try {
    await admin.unsafe(`create database ${name} owner ${ROLES.owner}`);
  } finally {
    await admin.end();
  }
  const pools: postgres.Sql[] = [];
  return {
    name,
    url: (role) => `postgres://${encodeURIComponent(role)}:${encodeURIComponent(role)}@127.0.0.1:${port}/${name}`,
    connect(role, options = {}) {
      const sql = postgres({ host: '127.0.0.1', port, user: role, password: role, database: name, max: 4, onnotice: () => {}, ...options });
      pools.push(sql);
      return sql;
    },
    async drop() {
      await Promise.all(pools.map((p) => p.end({ timeout: 2 }).catch(() => {})));
      const s = postgres(superuserOptions(port, 'postgres'));
      try {
        await s.unsafe(`drop database if exists ${name} with (force)`);
      } finally {
        await s.end();
      }
    },
  };
}
