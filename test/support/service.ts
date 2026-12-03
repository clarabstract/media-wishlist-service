// The service as a deployment starts it (startService with serviceSettings),
// on its own test database, with jwt-tenant-auth's local issuer standing in
// for Auth0. Test mode is the only change from production: it lets the
// token check list the local issuer, which is plain http on loopback.
import type net from 'node:net';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { newWireId, startService, type RunningService } from 'service-surfaces-host';
import { createClient, type Client as ConnectClient, type Interceptor, type Transport } from '@connectrpc/connect';
import { createConnectTransport, createGrpcWebTransport } from '@connectrpc/connect-node';
import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import postgres from 'postgres';
import { MediaWishlistService } from '../../src/gen/media_wishlist_pb.js';
import { migrationSql } from '../../src/migration.ts';
import { SERVICE_NAME, serviceSettings } from '../../src/settings.ts';
import { createTestDatabase, ROLES, type TestDatabase } from './cluster.ts';

export const PUBLIC_BASE_URL = 'https://wishlist.example.test';
export const AUDIENCE = `${PUBLIC_BASE_URL}/mcp`;
export const SCOPES = [`${SERVICE_NAME}:read`, `${SERVICE_NAME}:write`];
export const CONNECT_PREFIX = '/media_wishlist.v1.MediaWishlistService/';
/** The fake Auth0 user ID a stranger signs in with. */
export const STRANGER_SUB = 'auth0|000000000000000000000000';

/** The ways a script can call Connect on the HTTP/1.1 port. */
export const CONNECT_WAYS = ['connect-json', 'connect-binary', 'grpc-web'] as const;
export type ConnectWay = (typeof CONNECT_WAYS)[number];

export interface LogLine {
  level: 'error' | 'warn';
  message: string;
  details?: Record<string, unknown>;
}

export interface TestService {
  url: string;
  db: TestDatabase;
  /** A superuser pool on the service's database, for looking at rows directly. */
  superuser: postgres.Sql;
  issuer: LocalIssuer;
  running: RunningService;
  logs: LogLine[];
  household: string;
  /** The owner's token for chat: role CHAT in the household, as the Auth0 Action gives it. */
  chatToken(): Promise<string>;
  /** The script credential's token: role SCRIPT in the household. */
  scriptToken(): Promise<string>;
  /** A valid token for someone who signed in but isn't the owner: the Action adds no claims, so there is no user ID and no household. */
  strangerToken(): Promise<string>;
  /** A valid token with a user ID but no household. */
  noHouseholdToken(): Promise<string>;
  /** A real MCP client from the SDK, connected with `token`. */
  mcp(token: string): Promise<McpClient>;
  /** A real Connect client, over `way`, sending `token`. */
  connect(token: string | null, way?: ConnectWay): ConnectClient<typeof MediaWishlistService>;
  close(): Promise<void>;
}

export function connectTransport(baseUrl: string, way: ConnectWay, headers: Record<string, string>): Transport {
  const withHeaders: Interceptor = (next) => async (req) => {
    for (const [name, value] of Object.entries(headers)) req.header.set(name, value);
    return next(req);
  };
  if (way === 'grpc-web') return createGrpcWebTransport({ baseUrl, httpVersion: '1.1', interceptors: [withHeaders] });
  return createConnectTransport({ baseUrl, httpVersion: '1.1', useBinaryFormat: way === 'connect-binary', interceptors: [withHeaders] });
}

export async function startWishlist(label: string): Promise<TestService> {
  const db = await createTestDatabase(label);
  const owner = db.connect(ROLES.owner, { max: 1 });
  await owner.begin((tx) => tx.unsafe(migrationSql(ROLES.service)));
  await owner.end();
  const superuser = db.connect(ROLES.superuser, { max: 2 });
  const issuer = await startLocalIssuer({ mode: 'test' });
  const logs: LogLine[] = [];
  const logger = {
    error: (message: string, details?: Record<string, unknown>) => void logs.push({ level: 'error', message, ...(details ? { details } : {}) }),
    warn: (message: string, details?: Record<string, unknown>) => void logs.push({ level: 'warn', message, ...(details ? { details } : {}) }),
  };
  const running = await startService(
    serviceSettings(
      { databaseUrl: db.url(ROLES.service), issuer: issuer.issuer, keysUrl: issuer.keysUrl, claimNamespace: issuer.namespace, publicBaseUrl: PUBLIC_BASE_URL, port: 0 },
      { mode: 'test', logger, listenHost: '127.0.0.1' },
    ),
  );
  const url = `http://127.0.0.1:${(running.http1!.address() as net.AddressInfo).port}`;
  const household = newWireId();
  const ownerId = newWireId();
  const scriptId = newWireId();
  const member = (userId: string, role: string) =>
    issuer.issueToken({ audience: AUDIENCE, userId, tenants: { [household]: [role] }, defaultTenant: household, scopes: SCOPES });
  const ns = issuer.namespace;
  const mcpClients: McpClient[] = [];

  return {
    url,
    db,
    superuser,
    issuer,
    running,
    logs,
    household,
    chatToken: () => member(ownerId, 'CHAT'),
    scriptToken: () => member(scriptId, 'SCRIPT'),
    strangerToken: () =>
      issuer.issueToken({
        audience: AUDIENCE,
        userId: newWireId(),
        tenants: {},
        scopes: SCOPES,
        claims: { sub: STRANGER_SUB, [`${ns}user_id`]: undefined, [`${ns}tenants`]: undefined, [`${ns}default_tenant`]: undefined },
      }),
    noHouseholdToken: () => issuer.issueToken({ audience: AUDIENCE, userId: newWireId(), tenants: {}, scopes: SCOPES, claims: { sub: STRANGER_SUB } }),
    async mcp(token) {
      const client = new McpClient({ name: 'wishlist-test', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
      await client.connect(transport);
      mcpClients.push(client);
      return client;
    },
    connect(token, way = 'connect-json') {
      return createClient(MediaWishlistService, connectTransport(url, way, token === null ? {} : { authorization: `Bearer ${token}` }));
    },
    async close() {
      await Promise.all(mcpClients.map((c) => c.close().catch(() => {})));
      await running.close();
      await issuer.close();
      await db.drop();
    },
  };
}

/** The JSON a tool result's one text block holds. */
export function toolJson(result: { content?: unknown }): any {
  return JSON.parse((result.content as { type: string; text: string }[])[0]!.text);
}
