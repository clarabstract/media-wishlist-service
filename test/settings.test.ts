// The settings a deployment gets from its environment, and the migration's
// guard on the login name. No database.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { migrationSql } from '../src/migration.ts';
import { ConfigError, ENVIRONMENT_VARIABLES, configFromEnvironment, serviceSettings } from '../src/settings.ts';

const ENVIRONMENT = {
  DATABASE_URL: 'postgres://wishlist_service:secret@db.example.test:5432/wishlist',
  AUTH_ISSUER: 'https://issuer.example.test/',
  AUTH_JWKS_URL: 'https://issuer.example.test/.well-known/jwks.json',
  AUTH_CLAIM_NAMESPACE: 'https://claims.example.test/',
  PUBLIC_BASE_URL: 'https://wishlist.example.test',
  PORT: '8080',
};

describe('configFromEnvironment', () => {
  it('reads the six values', () => {
    assert.deepEqual(configFromEnvironment(ENVIRONMENT), {
      databaseUrl: ENVIRONMENT.DATABASE_URL,
      issuer: ENVIRONMENT.AUTH_ISSUER,
      keysUrl: ENVIRONMENT.AUTH_JWKS_URL,
      claimNamespace: ENVIRONMENT.AUTH_CLAIM_NAMESPACE,
      publicBaseUrl: ENVIRONMENT.PUBLIC_BASE_URL,
      port: 8080,
    });
  });

  it('names every missing or empty variable at once', () => {
    assert.throws(
      () => configFromEnvironment({ ...ENVIRONMENT, DATABASE_URL: undefined, AUTH_ISSUER: '', AUTH_JWKS_URL: '  ' }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.deepEqual(error.problems, ['DATABASE_URL is not set', 'AUTH_ISSUER is not set', 'AUTH_JWKS_URL is not set']);
        assert.match(error.message, /can't start/);
        return true;
      },
    );
    assert.throws(() => configFromEnvironment({}), (error: ConfigError) => error.problems.length === Object.keys(ENVIRONMENT_VARIABLES).length);
  });

  it('refuses a port that is not a whole number from 0 to 65535', () => {
    for (const PORT of ['80.5', '-1', '65536', 'http', '8080 ', '1e3']) {
      assert.throws(() => configFromEnvironment({ ...ENVIRONMENT, PORT }), /PORT must be a whole number/, PORT);
    }
    assert.equal(configFromEnvironment({ ...ENVIRONMENT, PORT: '0' }).port, 0);
  });
});

describe('serviceSettings', () => {
  const settings = serviceSettings(configFromEnvironment(ENVIRONMENT));

  it('serves MCP and Connect only, on the HTTP/1.1 port only, in production mode', () => {
    assert.deepEqual(settings.surfaces, { graphql: false, rest: false, jsonrpc: false });
    assert.ok(settings.connect?.service);
    assert.equal(settings.http1Port, 8080);
    assert.equal(settings.http2Port, undefined);
    assert.equal(settings.mode, undefined, 'production: only the runtime defaults apply');
    assert.equal(settings.serviceName, 'media-wishlist');
  });

  it('trusts the one issuer, with the Auth0 claim mapping under the namespace', () => {
    assert.deepEqual(settings.tokenCheck, {
      trustedIssuers: [{ issuer: ENVIRONMENT.AUTH_ISSUER, keysUrl: ENVIRONMENT.AUTH_JWKS_URL, claims: { provider: 'auth0', namespace: ENVIRONMENT.AUTH_CLAIM_NAMESPACE } }],
    });
    assert.equal(settings.publicBaseUrl, ENVIRONMENT.PUBLIC_BASE_URL);
    assert.deepEqual(settings.database, { url: ENVIRONMENT.DATABASE_URL, max: 5 });
  });

  it('has one handler per operation', () => {
    assert.deepEqual(Object.keys(settings.handlers).sort(), ['addItem', 'items', 'markItemObtained', 'markItemObtaining', 'markItemSearching', 'removeItem']);
  });
});

describe('migrationSql', () => {
  it('grants the tables to the service login, and refuses a login name that is not plain', () => {
    const sql = migrationSql('wishlist_service');
    assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON item TO wishlist_service;/);
    assert.match(sql, /GRANT SELECT, INSERT, UPDATE ON idempotency_key TO wishlist_service;/);
    assert.doesNotMatch(sql, /:service_login/);
    for (const login of ['', 'Wishlist', 'a;drop role x', 'a b', '"quoted"', '1abc']) {
      assert.throws(() => migrationSql(login), TypeError, login);
    }
  });
});
