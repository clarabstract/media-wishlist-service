// scripts/check-auth0.mjs: decoding and the claim checks, with fake unsigned
// tokens (the script never verifies signatures; the service does), and the
// whole run with a fake fetch, to see that no token or secret is printed.
// No database, no network.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  audienceFor,
  checkMemberToken,
  checkStrangerToken,
  decodeJwt,
  describeToken,
  fetchClientCredentialsToken,
  MAX_LIFETIME_S,
  run,
  scrub,
} from '../scripts/check-auth0.mjs';

const NOW = 1_800_000_000;
const ISSUER = 'https://your-tenant.eu.auth0.com/';
const NS = 'https://claims.example.test/';
const AUDIENCE = 'https://wishlist.example.test/mcp';
const HOUSEHOLD = '01jdq8m2k4t9v6x3c5b7n0p2r5';
const OWNER = '01jdq8m2k4t9v6x3c5b7n0p2r4';
const SCRIPT = '01jdq8m2k4t9v6x3c5b7n0p2r6';
const EXPECTED = { issuer: ISSUER, audience: AUDIENCE, namespace: NS, now: NOW };

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function fakeToken(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', typ: 'JWT', kid: 'key-1' }): string {
  return `${part(header)}.${part(payload)}.ZmFrZS1zaWduYXR1cmU`;
}

function member(userId: string, role: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    sub: 'auth0|000000000000000000000000',
    aud: [AUDIENCE, `${ISSUER}userinfo`],
    iat: NOW - 60,
    exp: NOW - 60 + 36_000,
    scope: 'openid media-wishlist:read media-wishlist:write',
    [`${NS}user_id`]: userId,
    [`${NS}tenants`]: { [HOUSEHOLD]: [role] },
    [`${NS}default_tenant`]: HOUSEHOLD,
    ...extra,
  };
}

const failures = (results: { status: string; name: string }[]) => results.filter((r) => r.status === 'fail').map((r) => r.name);
const statusOf = (results: { status: string; name: string }[], pattern: RegExp) => results.filter((r) => pattern.test(r.name)).map((r) => r.status);

describe('decodeJwt', () => {
  it('decodes the header and payload', () => {
    const { header, payload } = decodeJwt(fakeToken({ iss: ISSUER }));
    assert.equal(header.alg, 'RS256');
    assert.equal(payload.iss, ISSUER);
  });

  it('accepts a pasted "Bearer " prefix and surrounding space', () => {
    assert.equal(decodeJwt(`  Bearer ${fakeToken({ a: 1 })}\n`).payload.a, 1);
  });

  it('refuses what is not a signed JWT, saying nothing of the token', () => {
    const secretish = 'opaque-token-value-0123456789';
    const cases: [unknown, RegExp][] = [
      ['', /empty/],
      [undefined, /empty/],
      [secretish, /1 parts.*opaque/],
      ['a.b.c.d.e', /encrypted/],
      [`${part({ alg: 'RS256' })}.!!!.sig`, /payload is not base64url/],
      [`${part({ alg: 'RS256' })}.${Buffer.from('not json').toString('base64url')}.sig`, /payload is not JSON/],
      [`${part({ alg: 'RS256' })}.${part([1, 2])}.sig`, /payload is not a JSON object/],
    ];
    for (const [token, message] of cases) {
      assert.throws(
        () => decodeJwt(token),
        (error: Error) => {
          assert.match(error.message, message);
          assert.ok(!error.message.includes(secretish));
          return true;
        },
      );
    }
  });
});

describe('audienceFor', () => {
  it('is the origin plus /mcp, whatever path or trailing slash is given', () => {
    assert.equal(audienceFor('https://wishlist.example.test'), AUDIENCE);
    assert.equal(audienceFor('https://wishlist.example.test/'), AUDIENCE);
  });
});

describe('checkMemberToken', () => {
  it('passes the owner token the Action produces', () => {
    const results = checkMemberToken('chat token', decodeJwt(fakeToken(member(OWNER, 'CHAT'))), 'CHAT', { ...EXPECTED, household: HOUSEHOLD });
    assert.deepEqual(failures(results), []);
    assert.ok(results.some((r) => r.status === 'info' && /lifetime \(exp - iat\) 36000 s \(10 h 0 min\)/.test(r.name)));
  });

  it('takes the household from default_tenant when HOUSEHOLD_ID is not given', () => {
    const results = checkMemberToken('script token', decodeJwt(fakeToken(member(SCRIPT, 'SCRIPT'))), 'SCRIPT', EXPECTED);
    assert.deepEqual(failures(results), []);
    assert.ok(results.some((r) => r.status === 'info' && r.name.includes(HOUSEHOLD)));
  });

  it('fails the wrong role', () => {
    const results = checkMemberToken('chat token', decodeJwt(fakeToken(member(OWNER, 'SCRIPT'))), 'CHAT', EXPECTED);
    assert.deepEqual(failures(results), ['chat token: role']);
  });

  it('fails a token the Action added nothing to', () => {
    const payload = member(OWNER, 'CHAT');
    delete payload[`${NS}user_id`];
    delete payload[`${NS}tenants`];
    delete payload[`${NS}default_tenant`];
    const results = checkMemberToken('chat token', decodeJwt(fakeToken(payload)), 'CHAT', EXPECTED);
    assert.deepEqual(failures(results), [`chat token: ${NS}user_id`, `chat token: ${NS}tenants`]);
  });

  it('fails a tenants claim that did not survive as an object', () => {
    const results = checkMemberToken('chat token', decodeJwt(fakeToken(member(OWNER, 'CHAT', { [`${NS}tenants`]: `{"${HOUSEHOLD}":["CHAT"]}` }))), 'CHAT', EXPECTED);
    assert.deepEqual(failures(results), [`chat token: ${NS}tenants`]);
  });

  it('fails another household, a mismatched default and a malformed user ID', () => {
    const other = '01jdq8m2k4t9v6x3c5b7n0p2r7';
    assert.deepEqual(failures(checkMemberToken('t', decodeJwt(fakeToken(member(OWNER, 'CHAT'))), 'CHAT', { ...EXPECTED, household: other })), [`t: ${NS}tenants`]);
    assert.deepEqual(
      failures(checkMemberToken('t', decodeJwt(fakeToken(member(OWNER, 'CHAT', { [`${NS}tenants`]: { [HOUSEHOLD]: ['CHAT'], [other]: ['CHAT'] }, [`${NS}default_tenant`]: other }))), 'CHAT', { ...EXPECTED, household: HOUSEHOLD })),
      [`t: ${NS}default_tenant`],
    );
    assert.deepEqual(failures(checkMemberToken('t', decodeJwt(fakeToken(member(OWNER.toUpperCase(), 'CHAT'))), 'CHAT', EXPECTED)), [`t: ${NS}user_id`]);
  });

  it('fails the wrong issuer, audience, algorithm, a missing kid and missing scopes', () => {
    const payload = member(OWNER, 'CHAT', { iss: 'https://your-tenant.eu.auth0.com', aud: 'https://wishlist.example.test', scope: 'openid media-wishlist:read' });
    const results = checkMemberToken('t', decodeJwt(fakeToken(payload, { alg: 'HS256', typ: 'JWT' })), 'CHAT', EXPECTED);
    assert.deepEqual(failures(results), ['t: signing algorithm', 't: names its key (kid)', 't: issuer', 't: audience', 't: scopes']);
  });

  it('accepts a single-string audience', () => {
    assert.deepEqual(failures(checkMemberToken('t', decodeJwt(fakeToken(member(OWNER, 'CHAT', { aud: AUDIENCE }))), 'CHAT', EXPECTED)), []);
  });

  it('fails an expired token and a lifetime over a day and five minutes', () => {
    assert.deepEqual(failures(checkMemberToken('t', decodeJwt(fakeToken(member(OWNER, 'CHAT', { iat: NOW - 7200, exp: NOW - 1 }))), 'CHAT', EXPECTED)), ['t: expiry']);
    const long = member(OWNER, 'CHAT', { iat: NOW, exp: NOW + 2 * MAX_LIFETIME_S });
    assert.deepEqual(failures(checkMemberToken('t', decodeJwt(fakeToken(long)), 'CHAT', EXPECTED)), ['t: expiry', 't: lifetime']);
  });

  it("accepts Auth0's default 24-hour lifetime without a warning", () => {
    const results = checkMemberToken('t', decodeJwt(fakeToken(member(OWNER, 'CHAT', { iat: NOW, exp: NOW + MAX_LIFETIME_S }))), 'CHAT', EXPECTED);
    assert.deepEqual(failures(results), []);
    assert.deepEqual(statusOf(results, /^t: lifetime$/), []);
  });

  it('warns about a lifetime that uses up the clock tolerance', () => {
    const results = checkMemberToken('t', decodeJwt(fakeToken(member(OWNER, 'CHAT', { iat: NOW, exp: NOW + MAX_LIFETIME_S + 100 }))), 'CHAT', EXPECTED);
    assert.deepEqual(failures(results), []);
    assert.deepEqual(statusOf(results, /^t: lifetime$/), ['warn']);
  });

  it('fails a not-before in the future', () => {
    assert.deepEqual(failures(checkMemberToken('t', decodeJwt(fakeToken(member(OWNER, 'CHAT', { nbf: NOW + 30 }))), 'CHAT', EXPECTED)), ['t: not before']);
  });
});

describe('checkStrangerToken', () => {
  const stranger = () => {
    const payload = member(OWNER, 'CHAT');
    delete payload[`${NS}user_id`];
    delete payload[`${NS}tenants`];
    delete payload[`${NS}default_tenant`];
    return payload;
  };

  it('passes a token with no membership claims', () => {
    assert.deepEqual(failures(checkStrangerToken('s', decodeJwt(fakeToken(stranger())), EXPECTED)), []);
  });

  it('fails any membership claim', () => {
    for (const claim of ['user_id', 'tenants', 'default_tenant']) {
      const results = checkStrangerToken('s', decodeJwt(fakeToken({ ...stranger(), [`${NS}${claim}`]: 'x' })), EXPECTED);
      assert.deepEqual(failures(results), [`s: ${NS}${claim}`]);
    }
  });
});

describe('fetchClientCredentialsToken', () => {
  it("posts the client credentials grant to the issuer's token endpoint", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return Response.json({ access_token: 'issued', expires_in: 86100, scope: 'media-wishlist:read media-wishlist:write', token_type: 'Bearer' });
    }) as unknown as typeof fetch;
    const got = await fetchClientCredentialsToken({ issuer: ISSUER, clientId: 'client-id', clientSecret: 'client-secret-value', audience: AUDIENCE, fetch: fakeFetch });
    assert.deepEqual(got, { token: 'issued', expiresIn: 86100, scope: 'media-wishlist:read media-wishlist:write' });
    assert.equal(seen!.url, `${ISSUER}oauth/token`);
    assert.equal(seen!.init.method, 'POST');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(seen!.init.body))), {
      grant_type: 'client_credentials',
      client_id: 'client-id',
      client_secret: 'client-secret-value',
      audience: AUDIENCE,
    });
  });

  it("reports Auth0's error without the secret", async () => {
    const secret = 'client-secret-value';
    const fakeFetch = (async () => Response.json({ error: 'access_denied', error_description: `Unauthorized ${secret}` }, { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(fetchClientCredentialsToken({ issuer: ISSUER, clientId: 'c', clientSecret: secret, audience: AUDIENCE, fetch: fakeFetch }), (error: Error) => {
      assert.match(error.message, /401 \(access_denied: Unauthorized \[secret\]\)/);
      return true;
    });
  });
});

describe('scrub and describeToken', () => {
  it('removes every secret and shows only a token length', () => {
    assert.equal(scrub('a long-secret-1 b long-secret-1 c', ['long-secret-1']), 'a [redacted] b [redacted] c');
    assert.equal(describeToken('abc'), '[token, 3 characters, not shown]');
  });
});

describe('run', () => {
  const ENV = { AUTH_ISSUER: ISSUER, AUTH_CLAIM_NAMESPACE: NS, PUBLIC_BASE_URL: 'https://wishlist.example.test' };

  it('checks all three tokens, prints none of them or the secret, and exits 0', async () => {
    const chat = fakeToken(member(OWNER, 'CHAT'));
    const script = fakeToken(member(SCRIPT, 'SCRIPT', { aud: AUDIENCE, scope: 'media-wishlist:read media-wishlist:write' }));
    const strangerPayload = member(OWNER, 'CHAT');
    delete strangerPayload[`${NS}user_id`];
    delete strangerPayload[`${NS}tenants`];
    delete strangerPayload[`${NS}default_tenant`];
    const stranger = fakeToken(strangerPayload);
    const secret = 'script-client-secret-0123456789';
    const fakeFetch = (async (url: string) => {
      assert.equal(url, `${ISSUER}oauth/token`);
      return Response.json({ access_token: script, expires_in: 36_000 });
    }) as unknown as typeof fetch;
    const lines: string[] = [];
    const code = await run(
      { ...ENV, HOUSEHOLD_ID: HOUSEHOLD, CHAT_TOKEN: chat, SCRIPT_CLIENT_ID: 'script-client', SCRIPT_CLIENT_SECRET: secret, STRANGER_TOKEN: stranger },
      { fetch: fakeFetch, log: (line) => lines.push(line), now: () => NOW },
    );
    const output = lines.join('\n');
    assert.equal(code, 0, output);
    for (const hidden of [chat, script, stranger, secret]) assert.ok(!output.includes(hidden));
    for (const piece of [chat, script].map((t) => t.split('.')[1]!)) assert.ok(!output.includes(piece));
    assert.match(output, /PASS  chat token: role CHAT in the household/);
    assert.match(output, /PASS  script token: role SCRIPT in the household/);
    assert.match(output, /PASS  stranger token: no https:\/\/claims\.example\.test\/user_id/);
    assert.match(output, /SKIP  the running service \(d\)/);
    assert.match(output, /Every check passed/);
  });

  it('exits 1 with nothing to check, and names missing settings', async () => {
    const lines: string[] = [];
    assert.equal(await run(ENV, { log: (line) => lines.push(line), now: () => NOW }), 1);
    assert.match(lines.join('\n'), /Nothing was checked/);
    lines.length = 0;
    assert.equal(await run({ AUTH_ISSUER: 'https://your-tenant.eu.auth0.com' }, { log: (line) => lines.push(line) }), 1);
    const output = lines.join('\n');
    assert.match(output, /trailing slash/);
    assert.match(output, /AUTH_CLAIM_NAMESPACE is not set/);
    assert.match(output, /PUBLIC_BASE_URL is not set/);
  });

  it('exits 1 when a check fails', async () => {
    const lines: string[] = [];
    const code = await run({ ...ENV, CHAT_TOKEN: fakeToken(member(OWNER, 'SCRIPT')) }, { log: (line) => lines.push(line), now: () => NOW });
    assert.equal(code, 1);
    assert.match(lines.join('\n'), /FAIL  chat token: role/);
  });
});
