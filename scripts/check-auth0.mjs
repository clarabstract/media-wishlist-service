// Checks a real Auth0 tenant against what this service needs, before the
// service is trusted with it (AUTH0-SETUP.md, step by step). Every input comes
// from the environment; nothing is read from files. It never prints a token or
// a secret.
//
//   node scripts/check-auth0.mjs        (or: npm run check-auth0)
//
// Required:
//   AUTH_ISSUER            the tenant's issuer, exactly as tokens' iss names it (ends in "/")
//   AUTH_CLAIM_NAMESPACE   the Action's CLAIM_NAMESPACE (ends in "/")
//   PUBLIC_BASE_URL        the service's public origin; the audience is <PUBLIC_BASE_URL>/mcp
// Each of these turns on one group of checks:
//   CHAT_TOKEN             (a) the owner's access token, copied after signing in
//   SCRIPT_CLIENT_ID, SCRIPT_CLIENT_SECRET
//                          (b) fetch the script's token with client credentials
//                              (each run uses one machine-to-machine token from the tenant's quota)
//   SCRIPT_TOKEN           (b) instead: a script token you already have (uses no quota)
//   STRANGER_TOKEN         (c) a token for someone else who signed in: must carry no household
//   SERVICE_URL            (d) the running service: each token above is sent to MCP and to Connect
// Optional:
//   HOUSEHOLD_ID           the household the tokens must name (otherwise their default is reported)
//
// Exit code 0 when nothing failed, 1 otherwise (also when nothing could be checked).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVICE_NAME = 'media-wishlist';
export const SCOPES = [`${SERVICE_NAME}:read`, `${SERVICE_NAME}:write`];
/** jwt-tenant-auth refuses a token whose exp is more than this many seconds ahead (MAX_EXPIRY_AHEAD_S). */
export const MAX_LIFETIME_S = 24 * 60 * 60;
/** jwt-tenant-auth adds this much to the maximum (EXPIRY_CLOCK_TOLERANCE_S), so a service whose clock is behind the issuer's by up to this much still accepts a token of exactly the maximum. */
export const CLOCK_TOLERANCE_S = 300;
/** The signature algorithms jwt-tenant-auth accepts. */
export const ALLOWED_ALGORITHMS = ['RS256', 'PS256', 'ES256', 'EdDSA', 'Ed25519'];
export const CONNECT_ITEMS_PATH = '/media_wishlist.v1.MediaWishlistService/Items';
const WIRE_ID = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * @typedef {{ status: 'pass' | 'fail' | 'warn' | 'info' | 'skip', name: string, detail?: string }} Result
 * @typedef {{ issuer: string, audience: string, namespace: string, household?: string, now: number }} Expected
 */

/** @returns {Result} */
const result = (status, name, detail) => (detail === undefined ? { status, name } : { status, name, detail });

/** Says what a token looks like without showing any of it. */
export function describeToken(token) {
  return typeof token === 'string' ? `[token, ${token.length} characters, not shown]` : '[no token]';
}

function base64urlJson(part, what) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error(`its ${what} is not base64url`);
  let value;
  try {
    value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw new Error(`its ${what} is not JSON`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`its ${what} is not a JSON object`);
  return value;
}

/**
 * Decodes a compact JWS without verifying it (the service verifies; this only
 * looks at what Auth0 put in). Throws an Error whose message holds nothing
 * from the token.
 * @returns {{ header: Record<string, any>, payload: Record<string, any> }}
 */
export function decodeJwt(token) {
  if (typeof token !== 'string' || token.trim() === '') throw new Error('the token is empty');
  const trimmed = token.trim().replace(/^Bearer\s+/i, '');
  const parts = trimmed.split('.');
  if (parts.length === 5) throw new Error('it is an encrypted token (JWE): turn off JSON Web Encryption on the API');
  if (parts.length !== 3) throw new Error(`it has ${parts.length} parts, not the 3 of a signed JWT (an opaque token means the audience was not this API)`);
  return { header: base64urlJson(parts[0], 'header'), payload: base64urlJson(parts[1], 'payload') };
}

/** The audience a token must name: the MCP endpoint's address. */
export function audienceFor(publicBaseUrl) {
  return `${new URL(publicBaseUrl).origin}/mcp`;
}

function formatSeconds(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${seconds} s (${h} h ${m} min${s ? ` ${s} s` : ''})`;
}

/** Checks every token must pass: header, issuer, audience, times. */
function checkEnvelope(label, header, payload, expected) {
  const out = [];
  const alg = header.alg;
  if (ALLOWED_ALGORITHMS.includes(alg)) out.push(result('pass', `${label}: signed with ${alg}`));
  else out.push(result('fail', `${label}: signing algorithm`, `${JSON.stringify(alg)} is refused; the service accepts ${ALLOWED_ALGORITHMS.join(', ')} (use RS256 on the API)`));
  if (typeof header.kid === 'string' && header.kid !== '') out.push(result('pass', `${label}: names its key (kid)`));
  else out.push(result('fail', `${label}: names its key (kid)`, 'no kid in the header; the service refuses it'));

  if (payload.iss === expected.issuer) out.push(result('pass', `${label}: issuer is ${expected.issuer}`));
  else out.push(result('fail', `${label}: issuer`, `iss is ${JSON.stringify(payload.iss)}, expected ${JSON.stringify(expected.issuer)} exactly (AUTH_ISSUER)`));

  const aud = payload.aud;
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (audiences.includes(expected.audience)) out.push(result('pass', `${label}: audience includes ${expected.audience}`));
  else out.push(result('fail', `${label}: audience`, `aud is ${JSON.stringify(aud)}, expected ${JSON.stringify(expected.audience)} (the API identifier must be exactly this)`));

  const { exp, iat, nbf } = payload;
  if (typeof exp !== 'number') {
    out.push(result('fail', `${label}: expiry`, 'no numeric exp'));
  } else if (exp <= expected.now) {
    out.push(result('fail', `${label}: expiry`, `expired ${formatSeconds(expected.now - exp)} ago; get a fresh token`));
  } else if (exp > expected.now + MAX_LIFETIME_S + CLOCK_TOLERANCE_S) {
    out.push(result('fail', `${label}: expiry`, `exp is ${formatSeconds(exp - expected.now)} ahead; the service refuses more than ${formatSeconds(MAX_LIFETIME_S)}`));
  } else {
    out.push(result('pass', `${label}: expires in ${formatSeconds(exp - expected.now)}`));
  }
  if (typeof nbf === 'number' && nbf > expected.now) out.push(result('fail', `${label}: not before`, `nbf is ${nbf - expected.now} s in the future (the service has no clock tolerance)`));

  if (typeof exp === 'number' && typeof iat === 'number') {
    const lifetime = exp - iat;
    out.push(result('info', `${label}: lifetime (exp - iat) ${formatSeconds(lifetime)}`));
    if (lifetime > MAX_LIFETIME_S + CLOCK_TOLERANCE_S) {
      out.push(result('fail', `${label}: lifetime`, `over ${formatSeconds(MAX_LIFETIME_S + CLOCK_TOLERANCE_S)}: the service refuses it. Lower "Maximum Access Token Lifetime" on the API`));
    } else if (lifetime > MAX_LIFETIME_S) {
      out.push(
        result(
          'warn',
          `${label}: lifetime`,
          `over the service's ${MAX_LIFETIME_S} s: it uses up the service's ${CLOCK_TOLERANCE_S} s clock tolerance, and a token over ${MAX_LIFETIME_S + CLOCK_TOLERANCE_S} s is refused. Consider ${MAX_LIFETIME_S} s or less`,
        ),
      );
    }
    if (iat > expected.now + 60) out.push(result('warn', `${label}: issued at`, `iat is ${iat - expected.now} s in the future: this machine's clock is behind Auth0's`));
  } else {
    out.push(result('info', `${label}: lifetime unknown (no iat)`));
  }
  return out;
}

/**
 * The claims of a household member's token, as jwt-tenant-auth's Auth0
 * mapping reads them, for `role` (CHAT or SCRIPT).
 * @returns {Result[]}
 */
export function checkMemberToken(label, decoded, role, expected) {
  const { header, payload } = decoded;
  const out = checkEnvelope(label, header, payload, expected);
  const ns = expected.namespace;

  const scopes = typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [];
  const missing = SCOPES.filter((s) => !scopes.includes(s));
  if (missing.length === 0) out.push(result('pass', `${label}: scopes ${SCOPES.join(' ')}`));
  else out.push(result('fail', `${label}: scopes`, `missing ${missing.join(', ')} (scope is ${JSON.stringify(payload.scope ?? null)}); grant both on the API for this application`));

  const userId = payload[`${ns}user_id`];
  if (typeof userId === 'string' && WIRE_ID.test(userId)) out.push(result('pass', `${label}: ${ns}user_id is a wire-form ID`));
  else out.push(result('fail', `${label}: ${ns}user_id`, userId === undefined ? 'absent: the Action added nothing (wrong user or client, audience, namespace or secrets?)' : 'not a lowercase 26-character wire-form ID'));

  const tenants = payload[`${ns}tenants`];
  const defaultTenant = payload[`${ns}default_tenant`];
  if (tenants === null || typeof tenants !== 'object' || Array.isArray(tenants) || Object.keys(tenants).length === 0) {
    out.push(result('fail', `${label}: ${ns}tenants`, tenants === undefined ? 'absent: the token names no household' : 'not a non-empty JSON object (did Auth0 keep the object-valued claim?)'));
    return out;
  }
  const household = expected.household ?? defaultTenant;
  if (expected.household === undefined) out.push(result('info', `${label}: household (from default_tenant) ${JSON.stringify(defaultTenant)}`));
  if (typeof household !== 'string' || !WIRE_ID.test(household)) {
    out.push(result('fail', `${label}: household`, 'no wire-form household to check (set HOUSEHOLD_ID, or check default_tenant)'));
    return out;
  }
  if (!Object.hasOwn(tenants, household)) {
    out.push(result('fail', `${label}: ${ns}tenants`, `does not list household ${household}`));
    return out;
  }
  out.push(result('pass', `${label}: ${ns}tenants lists household ${household}`));
  const roles = tenants[household];
  if (Array.isArray(roles) && roles.includes(role)) out.push(result('pass', `${label}: role ${role} in the household`));
  else out.push(result('fail', `${label}: role`, `expected ${role} in the household, got ${JSON.stringify(roles)}`));
  if (defaultTenant === household) out.push(result('pass', `${label}: ${ns}default_tenant is the household`));
  else out.push(result('fail', `${label}: ${ns}default_tenant`, `is ${JSON.stringify(defaultTenant ?? null)}, expected ${household}`));
  return out;
}

/**
 * A stranger's token: issued for the API like the others, but the Action must
 * have added nothing, so the service refuses it as unauthenticated.
 * @returns {Result[]}
 */
export function checkStrangerToken(label, decoded, expected) {
  const { header, payload } = decoded;
  // An expired stranger token would be refused for that alone, which proves nothing, so expiry still counts.
  const out = checkEnvelope(label, header, payload, expected);
  const ns = expected.namespace;
  for (const claim of ['user_id', 'tenants', 'default_tenant']) {
    if (payload[`${ns}${claim}`] === undefined) out.push(result('pass', `${label}: no ${ns}${claim}`));
    else out.push(result('fail', `${label}: ${ns}${claim}`, 'present: the Action (or another one) gave a stranger membership claims'));
  }
  return out;
}

async function timedFetch(fetchImpl, url, init) {
  return fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

/**
 * Gets the script's token from Auth0's token endpoint with client credentials.
 * Error messages carry Auth0's error code and description, never the secret.
 * @returns {Promise<{ token: string, expiresIn: number | undefined, scope: string | undefined }>}
 */
export async function fetchClientCredentialsToken({ issuer, clientId, clientSecret, audience, fetch: fetchImpl = fetch }) {
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, audience });
  let response;
  try {
    response = await timedFetch(fetchImpl, new URL('oauth/token', issuer).href, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
    });
  } catch (error) {
    throw new Error(`the token request failed: ${error instanceof Error ? error.name : 'error'}`);
  }
  let json = null;
  try {
    json = await response.json();
  } catch {
    // reported below
  }
  if (!response.ok || !json || typeof json.access_token !== 'string') {
    const code = json && typeof json.error === 'string' ? json.error : 'no error code';
    const description = json && typeof json.error_description === 'string' ? `: ${json.error_description}` : '';
    throw new Error(`Auth0 answered ${response.status} (${code}${description})`.split(clientSecret).join('[secret]'));
  }
  return { token: json.access_token, expiresIn: typeof json.expires_in === 'number' ? json.expires_in : undefined, scope: typeof json.scope === 'string' ? json.scope : undefined };
}

/** The status and a short reason, from an MCP or Connect answer, with nothing from the token. */
async function answerOf(response) {
  const text = await response.text().catch(() => '');
  return { status: response.status, text: text.slice(0, 4000), challenge: response.headers.get('www-authenticate') };
}

function toolResultOf(text) {
  // The answer is JSON, or an SSE stream whose data lines hold the JSON-RPC message.
  const candidates = [text, ...text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim())];
  for (const candidate of candidates) {
    try {
      const message = JSON.parse(candidate);
      if (message && typeof message === 'object' && ('result' in message || 'error' in message)) return message;
    } catch {
      // try the next
    }
  }
  return null;
}

/**
 * Sends `token` to the running service: the MCP endpoint (a call to the
 * read-only `items` tool) and Connect (`Items`). Nothing is changed.
 * @returns {Promise<{ mcp: { accepted: boolean, status: number, detail: string }, connect: { accepted: boolean, status: number, detail: string } }>}
 */
export async function probeService({ serviceUrl, token, fetch: fetchImpl = fetch }) {
  const base = new URL(serviceUrl).origin;
  const auth = { authorization: `Bearer ${token}` };

  let mcp;
  try {
    const response = await timedFetch(fetchImpl, `${base}/mcp`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'items', arguments: { first: 1 } } }),
    });
    const answer = await answerOf(response);
    const message = answer.status === 200 ? toolResultOf(answer.text) : null;
    const toolError = message && (message.error || message.result?.isError);
    if (answer.status === 200 && message && !toolError) mcp = { accepted: true, status: 200, detail: 'the items tool ran' };
    else if (answer.status === 200) mcp = { accepted: false, status: 200, detail: `the items tool did not run: ${JSON.stringify(message?.error ?? message?.result?.content ?? answer.text.slice(0, 200))}` };
    else mcp = { accepted: false, status: answer.status, detail: answer.challenge ? `WWW-Authenticate: ${answer.challenge}` : answer.text.slice(0, 200) };
  } catch (error) {
    mcp = { accepted: false, status: 0, detail: `request failed: ${error instanceof Error ? error.message : String(error)}` };
  }

  let connect;
  try {
    const response = await timedFetch(fetchImpl, `${base}${CONNECT_ITEMS_PATH}`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'connect-protocol-version': '1' },
      body: JSON.stringify({ first: 1 }),
    });
    const answer = await answerOf(response);
    let code = '';
    try {
      code = JSON.parse(answer.text).code ?? '';
    } catch {
      // not JSON
    }
    connect = answer.status === 200 ? { accepted: true, status: 200, detail: 'Items ran' } : { accepted: false, status: answer.status, detail: code || answer.text.slice(0, 200) };
  } catch (error) {
    connect = { accepted: false, status: 0, detail: `request failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { mcp, connect };
}

/** What the service should do with each kind of token. */
function probeResults(label, probe, shouldAccept) {
  return ['mcp', 'connect'].map((surface) => {
    const { accepted, status, detail } = probe[surface];
    const name = `${label} on ${surface === 'mcp' ? 'MCP (/mcp, items tool)' : 'Connect (Items)'}`;
    if (shouldAccept) return accepted ? result('pass', `${name}: accepted`) : result('fail', `${name}: expected accepted`, `HTTP ${status}: ${detail}`);
    if (accepted) return result('fail', `${name}: expected refused`, 'the service ran the call');
    if (status === 401) return result('pass', `${name}: refused (401, unauthenticated)`);
    if (status === 403) return result('warn', `${name}: refused with 403`, `expected 401 for a token with no user; 403 means it carries a user but no household (${detail})`);
    return result('fail', `${name}: expected 401`, `HTTP ${status}: ${detail}`);
  });
}

/** Removes every secret value from a line before it is printed. */
export function scrub(line, secrets) {
  let out = line;
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 8) out = out.split(secret).join('[redacted]');
  return out;
}

/**
 * Runs every check its inputs allow, prints one line per result and returns
 * the exit code.
 * @param {Record<string, string | undefined>} env
 * @param {{ fetch?: typeof fetch, log?: (line: string) => void, now?: () => number }} [options]
 */
export async function run(env, { fetch: fetchImpl = fetch, log = console.log, now = () => Math.floor(Date.now() / 1000) } = {}) {
  const value = (name) => (typeof env[name] === 'string' && env[name].trim() !== '' ? env[name].trim() : undefined);
  const secrets = [value('CHAT_TOKEN'), value('SCRIPT_TOKEN'), value('STRANGER_TOKEN'), value('SCRIPT_CLIENT_SECRET')];
  const results = [];
  const print = (r) => {
    results.push(r);
    const tag = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', info: 'INFO', skip: 'SKIP' }[r.status];
    log(scrub(`${tag}  ${r.name}${r.detail ? ` -- ${r.detail}` : ''}`, secrets));
  };

  const problems = [];
  const issuer = value('AUTH_ISSUER');
  const namespace = value('AUTH_CLAIM_NAMESPACE');
  const publicBaseUrl = value('PUBLIC_BASE_URL');
  if (!issuer) problems.push('AUTH_ISSUER is not set');
  else if (!/^https:\/\/[^/]+\/$/.test(issuer)) problems.push('AUTH_ISSUER must be https://<tenant domain>/ with the trailing slash, exactly as tokens name it');
  if (!namespace) problems.push('AUTH_CLAIM_NAMESPACE is not set');
  else if (!/^https?:\/\/.+\/$/.test(namespace)) problems.push('AUTH_CLAIM_NAMESPACE must be an http(s) URL ending in "/"');
  let audience;
  if (!publicBaseUrl) problems.push('PUBLIC_BASE_URL is not set');
  else {
    try {
      audience = audienceFor(publicBaseUrl);
    } catch {
      problems.push('PUBLIC_BASE_URL is not a URL');
    }
  }
  const household = value('HOUSEHOLD_ID');
  if (household !== undefined && !WIRE_ID.test(household)) problems.push('HOUSEHOLD_ID must be a lowercase 26-character wire-form ID');
  if (problems.length) {
    for (const p of problems) print(result('fail', 'settings', p));
    return 1;
  }
  /** @type {Expected} */
  const expected = { issuer, audience, namespace, now: now(), ...(household ? { household } : {}) };
  print(result('info', `audience ${audience}, issuer ${issuer}, namespace ${namespace}`));

  const tokens = [];

  // (a) the owner's token
  const chat = value('CHAT_TOKEN');
  if (chat) {
    try {
      for (const r of checkMemberToken('chat token', decodeJwt(chat), 'CHAT', expected)) print(r);
      tokens.push({ label: 'chat token', token: chat, shouldAccept: true });
    } catch (error) {
      print(result('fail', 'chat token: decodes', error.message));
    }
  } else print(result('skip', 'chat token (a)', 'CHAT_TOKEN is not set'));

  // (b) the script's token
  let script = value('SCRIPT_TOKEN');
  const clientId = value('SCRIPT_CLIENT_ID');
  const clientSecret = value('SCRIPT_CLIENT_SECRET');
  if (!script && clientId && clientSecret) {
    try {
      const fetched = await fetchClientCredentialsToken({ issuer, clientId, clientSecret, audience, fetch: fetchImpl });
      script = fetched.token;
      secrets.push(script);
      print(result('pass', 'script token: fetched with client credentials (one token from the monthly quota)'));
      if (fetched.expiresIn !== undefined) print(result('info', `script token: expires_in ${formatSeconds(fetched.expiresIn)}`));
    } catch (error) {
      print(result('fail', 'script token: client credentials', scrub(error.message, [clientSecret])));
    }
  } else if (!script) {
    print(result('skip', 'script token (b)', 'set SCRIPT_CLIENT_ID and SCRIPT_CLIENT_SECRET, or SCRIPT_TOKEN'));
  }
  if (script) {
    try {
      for (const r of checkMemberToken('script token', decodeJwt(script), 'SCRIPT', expected)) print(r);
      tokens.push({ label: 'script token', token: script, shouldAccept: true });
    } catch (error) {
      print(result('fail', 'script token: decodes', error.message));
    }
  }

  // (c) a stranger's token
  const stranger = value('STRANGER_TOKEN');
  if (stranger) {
    try {
      for (const r of checkStrangerToken('stranger token', decodeJwt(stranger), expected)) print(r);
      tokens.push({ label: 'stranger token', token: stranger, shouldAccept: false });
    } catch (error) {
      print(result('fail', 'stranger token: decodes', error.message));
    }
  } else print(result('skip', 'stranger token (c)', 'STRANGER_TOKEN is not set'));

  // (d) the running service
  const serviceUrl = value('SERVICE_URL');
  if (serviceUrl && tokens.length) {
    for (const { label, token, shouldAccept } of tokens) {
      for (const r of probeResults(label, await probeService({ serviceUrl, token, fetch: fetchImpl }), shouldAccept)) print(r);
    }
  } else print(result('skip', 'the running service (d)', serviceUrl ? 'no token to send' : 'SERVICE_URL is not set'));

  const failed = results.filter((r) => r.status === 'fail').length;
  const checked = results.filter((r) => r.status === 'pass' || r.status === 'fail').length;
  log(`\n${failed ? `${failed} check(s) failed` : checked ? 'Every check passed' : 'Nothing was checked'}${results.some((r) => r.status === 'warn') ? ' (see WARN lines)' : ''}.`);
  return failed || !checked ? 1 : 0;
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exitCode = await run(process.env);
