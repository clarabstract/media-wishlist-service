// Who gets in, and what is served: the owner's chat role, the script's
// role, callers with no token or a stranger's token on MCP and on Connect
// (Connect protocol and gRPC-Web), and the surfaces that are switched off.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Code, ConnectError } from '@connectrpc/connect';
import { startLocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { newWireId } from 'service-surfaces-host';
import { ItemKind, ItemStatus, MediaWishlistService } from '../../src/gen/media_wishlist_pb.js';
import { AUDIENCE, CONNECT_PREFIX, CONNECT_WAYS, SCOPES, startWishlist, toolJson, type TestService } from '../support/service.ts';

async function refusal(call: Promise<unknown>): Promise<ConnectError> {
  try {
    await call;
  } catch (error) {
    return ConnectError.from(error);
  }
  assert.fail('the call was not refused');
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
};

let service: TestService;
let itemId: string;
before(async () => {
  service = await startWishlist('wishlist_access');
  const chat = await service.mcp(await service.chatToken());
  itemId = toolJson(await chat.callTool({ name: 'addItem', arguments: { title: 'Existing (1999)', kind: 'MOVIE' } })).item.id;
});
after(() => service.close());

/** A POST to the MCP endpoint without the SDK, to see the status and challenge. */
async function mcpPost(token: string | null): Promise<{ status: number; challenge: string | null; body: string }> {
  const response = await fetch(`${service.url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(INITIALIZE),
  });
  return { status: response.status, challenge: response.headers.get('www-authenticate'), body: await response.text() };
}

/** Every Connect method, called with harmless arguments. */
function everyMethod(client: ReturnType<TestService['connect']>, id: string) {
  return {
    items: () => client.items({}),
    addItem: () => client.addItem({ title: `Refused ${newWireId()}`, kind: ItemKind.GAME }),
    removeItem: () => client.removeItem({ id }),
    markItemSearching: () => client.markItemSearching({ id }),
    markItemObtaining: () => client.markItemObtaining({ id }),
    markItemObtained: () => client.markItemObtained({ id }),
  };
}

async function itemRows() {
  return (await service.superuser`select title, status from item order by id`).map((r) => ({ ...r }));
}

describe('callers who are refused', () => {
  const cases = [
    { who: 'a caller with no token', token: async () => null, mcpStatus: 401, connectCode: Code.Unauthenticated },
    { who: 'a stranger who signed in (valid token, no user and no household)', token: () => service.strangerToken(), mcpStatus: 401, connectCode: Code.Unauthenticated },
    { who: 'a signed-in user with no household', token: () => service.noHouseholdToken(), mcpStatus: 403, connectCode: Code.PermissionDenied },
    { who: 'a token for another audience', token: () => service.issuer.issueToken({ audience: 'https://other.example.test/mcp', userId: newWireId(), tenants: { [service.household]: ['CHAT'] }, scopes: SCOPES }), mcpStatus: 401, connectCode: Code.Unauthenticated },
    {
      who: 'a token from an issuer the service does not trust, naming the household',
      token: async () => {
        const other = await startLocalIssuer({ mode: 'test' });
        try {
          return await other.issueToken({ audience: AUDIENCE, userId: newWireId(), tenants: { [service.household]: ['CHAT', 'SCRIPT'] }, scopes: SCOPES });
        } finally {
          await other.close();
        }
      },
      mcpStatus: 401,
      connectCode: Code.Unauthenticated,
    },
  ];

  for (const { who, token, mcpStatus, connectCode } of cases) {
    it(`refuses ${who} on MCP`, async () => {
      const before = await itemRows();
      const answer = await mcpPost(await token());
      assert.equal(answer.status, mcpStatus, answer.body);
      if (mcpStatus === 401) assert.match(answer.challenge ?? '', /^Bearer /);
      assert.doesNotMatch(answer.body, /Existing/);
      const t = await token();
      if (t) await assert.rejects(service.mcp(t), 'the SDK client cannot connect');
      assert.deepEqual(await itemRows(), before);
    });

    for (const way of CONNECT_WAYS) {
      it(`refuses ${who} on Connect (${way}) for every method`, async () => {
        const before = await itemRows();
        const t = await token();
        for (const [name, call] of Object.entries(everyMethod(service.connect(t, way), itemId))) {
          const error = await refusal(call());
          assert.equal(error.code, connectCode, `${name}: ${error.message}`);
          assert.doesNotMatch(error.message, /Existing/);
        }
        assert.deepEqual(await itemRows(), before, 'nothing changed');
      });
    }
  }

  it('refuses a tokenless Connect call to a method that does not exist exactly like one that does', async () => {
    const answers = [];
    for (const method of ['Items', 'AddItem', 'NoSuchMethod']) {
      const response = await fetch(`${service.url}${CONNECT_PREFIX}${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
        body: '{}',
      });
      answers.push({ status: response.status, body: await response.text() });
    }
    assert.equal(answers[0]!.status, 401);
    assert.deepEqual(answers[1], answers[0]);
    assert.deepEqual(answers[2], answers[0]);
  });
});

describe('the two roles', () => {
  it('gives the script credential the six methods of the contract, of which only listing and the three marks work', async () => {
    assert.deepEqual(
      MediaWishlistService.methods.map((m) => m.name),
      ['AddItem', 'Items', 'MarkItemObtained', 'MarkItemObtaining', 'MarkItemSearching', 'RemoveItem'],
    );
    const script = service.connect(await service.scriptToken());
    const calls = everyMethod(script, itemId);
    assert.ok((await calls.items()).items.some((i) => i.id === itemId));
    assert.equal((await calls.markItemSearching()).item?.status, ItemStatus.SEARCHING);
    assert.equal((await calls.markItemObtaining()).item?.status, ItemStatus.OBTAINING);
    for (const name of ['addItem', 'removeItem'] as const) {
      const error = await refusal(calls[name]());
      assert.equal(error.code, Code.PermissionDenied, name);
    }
    const { id } = toolJson(await (await service.mcp(await service.chatToken())).callTool({ name: 'addItem', arguments: { title: 'Obtained by script (1998)', kind: 'GAME' } })).item;
    assert.equal((await script.markItemObtained({ id })).item?.status, ItemStatus.OBTAINED);
    assert.ok((await itemRows()).some((r) => r.title === 'Existing (1999)'), 'removeItem did nothing');
  });

  it('refuses the script adding or removing over MCP too', async () => {
    const mcp = await service.mcp(await service.scriptToken());
    for (const [name, args] of [
      ['addItem', { title: 'Script over MCP (1997)', kind: 'MOVIE' }],
      ['removeItem', { id: itemId }],
    ] as const) {
      const result = await mcp.callTool({ name, arguments: args });
      assert.equal(result.isError, true, name);
      assert.match((result.content as { text: string }[])[0]!.text, /Not allowed/);
    }
    assert.ok((await itemRows()).some((r) => r.title === 'Existing (1999)'));
    assert.ok(!(await itemRows()).some((r) => r.title === 'Script over MCP (1997)'));
  });

  it('refuses the owner marking over Connect too, and lets the owner add, list and remove there', async () => {
    const chat = service.connect(await service.chatToken());
    for (const name of ['markItemSearching', 'markItemObtaining', 'markItemObtained'] as const) {
      assert.equal((await refusal(chat[name]({ id: itemId }))).code, Code.PermissionDenied, name);
    }
    const added = await chat.addItem({ title: 'Owner over Connect (1996)', kind: ItemKind.SHOW });
    assert.ok((await chat.items({})).items.some((i) => i.id === added.item?.id));
    assert.equal((await chat.removeItem({ id: added.item!.id })).id, added.item!.id);
  });

  it('refuses a token without the write scope for a change (Connect)', async () => {
    const readOnly = await service.issuer.issueToken({ audience: AUDIENCE, userId: newWireId(), tenants: { [service.household]: ['SCRIPT'] }, defaultTenant: service.household, scopes: [SCOPES[0]!] });
    assert.ok((await service.connect(readOnly).items({})).items.length > 0, 'it can list');
    assert.equal((await refusal(service.connect(readOnly).markItemSearching({ id: itemId }))).code, Code.PermissionDenied);
  });
});

describe('what the service serves', () => {
  const OFF = ['/graphql', '/api/items', '/api/addItem', '/api/openapi.json', '/jsonrpc'];

  it('serves no GraphQL, REST or JSON-RPC address: without a token they are refused like any unknown path, and with one they are not found', async () => {
    const answer = async (path: string, token?: string) => {
      const response = await fetch(`${service.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ query: '{ items { items { title } } }', jsonrpc: '2.0', id: 1, method: 'items', params: {} }),
      });
      return { status: response.status, body: await response.text() };
    };
    const nowhere = await answer('/nowhere');
    assert.equal(nowhere.status, 401);
    const chat = await service.chatToken();
    for (const path of OFF) {
      assert.deepEqual(await answer(path), nowhere, `${path} without a token`);
      const withToken = await answer(path, chat);
      assert.equal(withToken.status, 404, `${path} with a token`);
      assert.doesNotMatch(withToken.body, /Existing/);
      const get = await fetch(`${service.url}${path}`, { headers: { authorization: `Bearer ${chat}` } });
      await get.arrayBuffer();
      assert.equal(get.status, 404, `GET ${path}`);
    }
  });

  it('listens on HTTP/1.1 only, and serves the login discovery document for MCP', async () => {
    assert.ok(service.running.http1);
    assert.equal(service.running.http2, null);
    const document = await (await fetch(`${service.url}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(document.resource, AUDIENCE);
    assert.deepEqual(document.authorization_servers, [service.issuer.issuer]);
    assert.deepEqual(document.scopes_supported, SCOPES);
  });

  it('lists the six operations as MCP tools', async () => {
    const mcp = await service.mcp(await service.chatToken());
    const { tools } = await mcp.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['addItem', 'items', 'markItemObtained', 'markItemObtaining', 'markItemSearching', 'removeItem']);
  });
});
