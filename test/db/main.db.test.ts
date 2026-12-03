// `npm start` as a deployment runs it: src/main.ts in its own process,
// configured by environment variables only, in production mode.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { migrationSql } from '../../src/migration.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';

const MAIN = fileURLToPath(new URL('../../src/main.ts', import.meta.url));
/** What Windows needs to start a process at all; nothing of the service's. */
const BASE_ENVIRONMENT = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP'].filter((k) => process.env[k]).map((k) => [k, process.env[k]!]));

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Runs main.ts until it exits or prints that it is listening. */
function startMain(environment: Record<string, string>): Promise<{ child: ChildProcess; listening: boolean; code: number | null; output: string }> {
  const child = spawn(process.execPath, [MAIN], { env: { ...BASE_ENVIRONMENT, ...environment }, windowsHide: true });
  let output = '';
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ child, listening: false, code: null, output: `${output}\n(timed out)` }), 30_000);
    const onData = (data: Buffer) => {
      output += data;
      if (/is listening on port/.test(output)) {
        clearTimeout(timer);
        resolve({ child, listening: true, code: null, output });
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ child, listening: false, code, output });
    });
  });
}

function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill();
  });
}

describe('npm start', () => {
  let db: TestDatabase;
  let environment: Record<string, string>;
  before(async () => {
    db = await createTestDatabase('wishlist_main');
    const owner = db.connect(ROLES.owner, { max: 1 });
    await owner.begin((tx) => tx.unsafe(migrationSql(ROLES.service)));
    await owner.end();
    environment = {
      DATABASE_URL: db.url(ROLES.service),
      AUTH_ISSUER: 'https://issuer.example.test/',
      AUTH_JWKS_URL: 'https://issuer.example.test/.well-known/jwks.json',
      AUTH_CLAIM_NAMESPACE: 'https://claims.example.test/',
      PUBLIC_BASE_URL: 'https://wishlist.example.test',
      PORT: String(await freePort()),
    };
  });
  after(() => db.drop());

  it('stops at once, naming every missing variable, when the environment has none of them', async () => {
    const { code, output } = await startMain({});
    assert.equal(code, 1);
    for (const name of ['DATABASE_URL', 'AUTH_ISSUER', 'AUTH_JWKS_URL', 'AUTH_CLAIM_NAMESPACE', 'PUBLIC_BASE_URL', 'PORT']) {
      assert.match(output, new RegExp(`${name} is not set`));
    }
  });

  it('runs in production mode: it refuses a plain-http public address', async () => {
    const { code, output } = await startMain({ ...environment, PUBLIC_BASE_URL: 'http://127.0.0.1:8080' });
    assert.equal(code, 1);
    assert.match(output, /can't start: ServiceSettingsError/);
    assert.match(output, /publicBaseUrl/);
  });

  it('stops with the reason when the database login is wrong', async () => {
    const { code, output } = await startMain({ ...environment, DATABASE_URL: db.url(ROLES.owner) });
    assert.equal(code, 1, output);
    assert.match(output, /can't start: TenantWallError/, 'the table owner is not allowed as the service login');
  });

  it('refuses to start when the service login runs transactions above read committed', async () => {
    const su = db.connect(ROLES.superuser, { max: 1 });
    await su.unsafe(`alter role ${ROLES.service} set default_transaction_isolation = 'repeatable read'`);
    try {
      const { code, output } = await startMain(environment);
      assert.equal(code, 1, output);
      assert.match(output, /isolation level "repeatable read", but the service needs "read committed"/);
    } finally {
      await su.unsafe(`alter role ${ROLES.service} reset default_transaction_isolation`);
    }
  });

  it('refuses to start when the database is not UTF8', async () => {
    const su = db.connect(ROLES.superuser, { max: 1 });
    const ascii = `${db.name}_ascii`;
    await su.unsafe(`create database ${ascii} owner ${ROLES.owner} encoding 'SQL_ASCII' template template0`);
    try {
      const { code, output } = await startMain({ ...environment, DATABASE_URL: db.url(ROLES.service).replace(`/${db.name}`, `/${ascii}`) });
      assert.equal(code, 1, output);
      assert.match(output, /encoding is "SQL_ASCII", but the service needs "UTF8"/);
    } finally {
      await su.unsafe(`drop database if exists ${ascii} with (force)`);
    }
  });

  it('listens on PORT and serves MCP and Connect only, refusing a caller without a token', async () => {
    const { child, listening, output } = await startMain(environment);
    try {
      assert.ok(listening, output);
      const base = `http://127.0.0.1:${environment.PORT}`;
      const document = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
      assert.equal(document.resource, 'https://wishlist.example.test/mcp');
      assert.deepEqual(document.authorization_servers, ['https://issuer.example.test/']);
      for (const path of ['/mcp', '/media_wishlist.v1.MediaWishlistService/Items', '/graphql', '/api/items', '/jsonrpc']) {
        const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        await response.arrayBuffer();
        assert.equal(response.status, 401, path);
      }
    } finally {
      await stop(child);
    }
  });
});
