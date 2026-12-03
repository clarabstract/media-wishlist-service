// The service's settings for service-surfaces-host, from six values that
// come from the environment. Everything else is fixed here: MCP for the
// owner's chat and Connect for scripts, on the HTTP/1.1 port only, with
// GraphQL, REST and JSON-RPC switched off.
import { fileURLToPath } from 'node:url';
import type { ServiceSettings } from 'service-surfaces-host';
import { MediaWishlistService } from './gen/media_wishlist_pb.js';
import { handlers } from './handlers.ts';

export const SERVICE_NAME = 'media-wishlist';
export const SCHEMA_FILES = ['../spec/schema.graphql', '../spec/framework.graphql'].map((file) => fileURLToPath(new URL(file, import.meta.url)));
/** Connections the service's pool may open. */
export const DATABASE_POOL_SIZE = 5;

/** The six values a deployment gives the service. */
export interface WishlistConfig {
  /** postgres:// URL for the service's own login, which owns no tables. */
  databaseUrl: string;
  /** The token issuer, exactly as tokens' `iss` names it, such as `https://example.eu.auth0.com/`. */
  issuer: string;
  /** The issuer's JWK Set, on the issuer's own origin. */
  keysUrl: string;
  /** The namespace of the membership claims, such as `https://claims.example.test/`. */
  claimNamespace: string;
  /** The service's public origin; tokens must name `<publicBaseUrl>/mcp` as their audience. */
  publicBaseUrl: string;
  /** The HTTP/1.1 port. */
  port: number;
}

/** The environment variable each value comes from. */
export const ENVIRONMENT_VARIABLES: Readonly<Record<keyof WishlistConfig, string>> = {
  databaseUrl: 'DATABASE_URL',
  issuer: 'AUTH_ISSUER',
  keysUrl: 'AUTH_JWKS_URL',
  claimNamespace: 'AUTH_CLAIM_NAMESPACE',
  publicBaseUrl: 'PUBLIC_BASE_URL',
  port: 'PORT',
};

export class ConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`media-wishlist-service can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * Reads the six values from `environment`, or throws a ConfigError naming
 * every one that is missing or empty, and a port that isn't a whole number
 * from 0 to 65535. Whether the URLs are acceptable is the runtime's check,
 * made when the service starts.
 */
export function configFromEnvironment(environment: Readonly<Record<string, string | undefined>>): WishlistConfig {
  const problems: string[] = [];
  const read = (key: keyof WishlistConfig): string => {
    const name = ENVIRONMENT_VARIABLES[key];
    const value = environment[name];
    if (value === undefined || value.trim() === '') {
      problems.push(`${name} is not set`);
      return '';
    }
    return value;
  };
  const config = {
    databaseUrl: read('databaseUrl'),
    issuer: read('issuer'),
    keysUrl: read('keysUrl'),
    claimNamespace: read('claimNamespace'),
    publicBaseUrl: read('publicBaseUrl'),
    port: 0,
  };
  const port = read('port');
  if (port !== '') {
    if (/^\d{1,5}$/.test(port) && Number(port) <= 65535) config.port = Number(port);
    else problems.push(`${ENVIRONMENT_VARIABLES.port} must be a whole number from 0 to 65535`);
  }
  if (problems.length) throw new ConfigError(problems);
  return config;
}

/**
 * The settings `startService` takes. `extra` is for tests only (test mode,
 * a logger, a listen address): a deployment passes nothing, so it runs in
 * production mode.
 */
export function serviceSettings(config: WishlistConfig, extra: Pick<ServiceSettings, 'mode' | 'logger' | 'listenHost'> = {}): ServiceSettings {
  return {
    serviceName: SERVICE_NAME,
    schemaFiles: SCHEMA_FILES,
    handlers,
    database: { url: config.databaseUrl, max: DATABASE_POOL_SIZE },
    tokenCheck: {
      trustedIssuers: [{ issuer: config.issuer, keysUrl: config.keysUrl, claims: { provider: 'auth0', namespace: config.claimNamespace } }],
    },
    publicBaseUrl: config.publicBaseUrl,
    surfaces: { graphql: false, rest: false, jsonrpc: false },
    connect: { service: MediaWishlistService },
    http1Port: config.port,
    ...extra,
  };
}
