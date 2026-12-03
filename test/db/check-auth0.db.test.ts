// scripts/check-auth0.mjs's step (d) against the real service, with the
// local issuer standing in for Auth0: the owner's and the script's tokens are
// accepted on MCP and Connect, and a stranger's is refused with 401.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { probeService } from '../../scripts/check-auth0.mjs';
import { startWishlist, type TestService } from '../support/service.ts';

let service: TestService;
before(async () => {
  service = await startWishlist('wishlist_check_auth0');
});
after(() => service.close());

describe('probeService', () => {
  it("accepts the owner's and the script's tokens on both surfaces", async () => {
    for (const token of [await service.chatToken(), await service.scriptToken()]) {
      const probe = await probeService({ serviceUrl: service.url, token });
      assert.deepEqual(
        { mcp: probe.mcp.accepted, connect: probe.connect.accepted },
        { mcp: true, connect: true },
        JSON.stringify(probe),
      );
    }
  });

  it("refuses a stranger's token with 401 on both surfaces", async () => {
    const probe = await probeService({ serviceUrl: service.url, token: await service.strangerToken() });
    assert.deepEqual(
      { mcp: [probe.mcp.accepted, probe.mcp.status], connect: [probe.connect.accepted, probe.connect.status, probe.connect.detail] },
      { mcp: [false, 401], connect: [false, 401, 'unauthenticated'] },
    );
  });

  it('refuses a token with a user and no household with 403', async () => {
    const probe = await probeService({ serviceUrl: service.url, token: await service.noHouseholdToken() });
    assert.deepEqual([probe.mcp.status, probe.connect.status], [403, 403]);
  });

  it('runs the whole check against the service, with a script token it was given', async () => {
    const lines: string[] = [];
    const { run } = await import('../../scripts/check-auth0.mjs');
    const code = await run(
      {
        AUTH_ISSUER: 'https://your-tenant.eu.auth0.com/',
        AUTH_CLAIM_NAMESPACE: service.issuer.namespace,
        PUBLIC_BASE_URL: 'https://wishlist.example.test',
        SCRIPT_TOKEN: await service.scriptToken(),
        STRANGER_TOKEN: await service.strangerToken(),
        SERVICE_URL: service.url,
      },
      { log: (line) => lines.push(line) },
    );
    const output = lines.join('\n');
    // The local issuer is not the issuer named above, so the issuer checks fail; the service checks must pass.
    assert.equal(code, 1);
    assert.match(output, /PASS  script token on MCP \(\/mcp, items tool\): accepted/);
    assert.match(output, /PASS  script token on Connect \(Items\): accepted/);
    assert.match(output, /PASS  stranger token on MCP \(\/mcp, items tool\): refused \(401, unauthenticated\)/);
    assert.match(output, /PASS  stranger token on Connect \(Items\): refused \(401, unauthenticated\)/);
  });
});
