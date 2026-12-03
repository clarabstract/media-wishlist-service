// Behaviours that need a deliberate set-up: a lost race made deterministic,
// two households, a list changing between pages, and idempotency keys on Connect.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Code, ConnectError } from '@connectrpc/connect';
import { decodeId, encodeId, newWireId } from 'service-surfaces-host';
import { ItemKind, ItemStatus, TitleTakenSchema } from '../../src/gen/media_wishlist_pb.js';
import { AUDIENCE, CONNECT_WAYS, SCOPES, startWishlist, toolJson, type TestService } from '../support/service.ts';

async function refusal(call: Promise<unknown>): Promise<ConnectError> {
  try {
    await call;
  } catch (error) {
    return ConnectError.from(error);
  }
  assert.fail('the call was not refused');
}

let service: TestService;
before(async () => {
  service = await startWishlist('wishlist_review');
});
after(() => service.close());

const addOverMcp = async (token: string, title: string) => {
  const client = await service.mcp(token);
  const result = await client.callTool({ name: 'addItem', arguments: { title, kind: 'MOVIE' } });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  return toolJson(result).item as { id: string; title: string };
};

describe('a concurrent add that loses', () => {
  it('waits for the winner to commit, then answers TitleTaken with the winner\'s item', async () => {
    const title = 'Held open (2020)';
    const tenant = decodeId(service.household)!;
    const winnerId = crypto.randomUUID();
    const chat = service.connect(await service.chatToken());
    let loser: Promise<unknown> | undefined;
    let settled = false;
    await service.superuser.begin(async (tx) => {
      await tx`insert into item (tenant_id, id, title, kind) values (${tenant}, ${winnerId}, ${title}, 'movie')`;
      loser = chat.addItem({ title, kind: ItemKind.MOVIE }).then(
        (r) => ((settled = true), r),
        (e: unknown) => ((settled = true), Promise.reject(e)),
      );
      loser.catch(() => {});
      // Wait until a service connection is blocked on this open transaction.
      for (let i = 0; i < 200; i++) {
        const [waiting] = await tx`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event = 'transactionid' and pid <> pg_backend_pid()`;
        if (waiting!.n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(settled, false, 'the loser waits for the open transaction');
    });
    const error = await refusal(loser!);
    assert.equal(error.code, Code.FailedPrecondition);
    const taken = error.findDetails(TitleTakenSchema)[0];
    assert.ok(taken, 'TitleTaken');
    assert.equal(taken.item?.id, encodeId(winnerId));
    assert.equal(taken.item?.title, title);
    const [row] = await service.superuser`select count(*)::int as n from item where title = ${title}`;
    assert.equal(row!.n, 1);
  });
});

describe('two households', () => {
  it('keep separate lists: B sees nothing of A, cannot remove or mark A\'s items, and can add a title A has', async () => {
    const otherHousehold = newWireId();
    const issue = (role: string) =>
      service.issuer.issueToken({ audience: AUDIENCE, userId: newWireId(), tenants: { [otherHousehold]: [role] }, defaultTenant: otherHousehold, scopes: SCOPES });
    const aChat = await service.chatToken();
    const bChat = await issue('CHAT');
    const bScript = await issue('SCRIPT');
    const a = await addOverMcp(aChat, 'Shared title (2021)');
    const aOther = await addOverMcp(aChat, 'Only in A (2021)');

    // B, over MCP
    const b = await service.mcp(bChat);
    const listed = toolJson(await b.callTool({ name: 'items', arguments: {} }));
    assert.deepEqual(listed.items, []);
    for (const name of ['removeItem']) {
      const result = toolJson(await b.callTool({ name, arguments: { id: a.id } }));
      assert.equal(result.errors[0].__typename, 'NotFound', name);
    }
    const bAdded = await addOverMcp(bChat, a.title);
    assert.notEqual(bAdded.id, a.id);

    // B, over Connect: the script marks A's item, B's chat removes it
    const script = service.connect(bScript, 'connect-binary');
    const marked = await refusal(script.markItemObtained({ id: a.id }));
    assert.equal(marked.code, Code.NotFound);
    const removed = await refusal(service.connect(bChat, 'connect-json').removeItem({ id: aOther.id }));
    assert.equal(removed.code, Code.NotFound);
    assert.deepEqual((await script.items({})).items.map((i) => i.id), [bAdded.id]);

    // A is untouched: both its items are still new, and A's own title is still its item.
    const rows = await service.superuser`select id, status from item where id in (${decodeId(a.id)!}, ${decodeId(aOther.id)!})`;
    assert.deepEqual(rows.map((r) => [r.id, r.status]).sort(), [[decodeId(a.id), 'new'], [decodeId(aOther.id), 'new']].sort());
    const again = toolJson(await (await service.mcp(aChat)).callTool({ name: 'addItem', arguments: { title: a.title, kind: 'MOVIE' } }));
    assert.equal(again.errors[0].item.id, a.id);
  });
});

describe('paging while the list changes', () => {
  it('finishes the pass without an error or a repeated item after the last item of the first page is removed and two are added', async () => {
    const chat = service.connect(await service.chatToken());
    const script = service.connect(await service.scriptToken());
    const before = new Set((await script.items({})).items.map((i) => i.id));
    const added = [];
    for (let n = 0; n < 5; n++) added.push((await chat.addItem({ title: `Paged ${n}`, kind: ItemKind.GAME })).item!.id);
    // Start the pass after the items already on the list, so the pages are known.
    const seen: string[] = [];
    let after = undefined as string | undefined;
    const startAt = [...before].length;
    const page1 = await script.items({ first: startAt + 3 });
    seen.push(...page1.items.map((i) => i.id));
    assert.ok(page1.next);
    const last = page1.items.at(-1)!.id;
    await chat.removeItem({ id: last });
    const late = [];
    for (let n = 0; n < 2; n++) late.push((await chat.addItem({ title: `Paged late ${n}`, kind: ItemKind.GAME })).item!.id);
    after = page1.next;
    while (after) {
      const page = await script.items({ first: 2, after });
      seen.push(...page.items.map((i) => i.id));
      after = page.next;
    }
    assert.equal(new Set(seen).size, seen.length, 'no item twice');
    assert.ok(!seen.slice(page1.items.length).includes(last), 'the removed item does not come back');
    for (const id of [...added.filter((id) => id !== last), ...late]) assert.ok(seen.includes(id), `${id} was listed`);
  });
});

for (const way of CONNECT_WAYS) {
  describe(`idempotency keys over ${way}`, () => {
    it('AddItem: the same key repeats the first result; the same key with other arguments is invalid_argument', async () => {
      const chat = service.connect(await service.chatToken(), way);
      const key = `add-${way}`;
      const first = await chat.addItem({ title: `Keyed add ${way}`, kind: ItemKind.MOVIE, idempotencyKey: key });
      const retry = await chat.addItem({ title: `Keyed add ${way}`, kind: ItemKind.MOVIE, idempotencyKey: key });
      assert.equal(retry.item?.id, first.item?.id);
      const other = await refusal(chat.addItem({ title: `Another keyed add ${way}`, kind: ItemKind.MOVIE, idempotencyKey: key }));
      assert.equal(other.code, Code.InvalidArgument);
      const [row] = await service.superuser`select count(*)::int as n from item where title ilike ${`%keyed add ${way}`}`;
      assert.equal(row!.n, 1);
    });

    it('MarkItemObtained: the same key repeats the first result, not AlreadyObtained; the same key for another item is invalid_argument', async () => {
      const chat = service.connect(await service.chatToken(), way);
      const script = service.connect(await service.scriptToken(), way);
      const one = (await chat.addItem({ title: `Keyed mark one ${way}`, kind: ItemKind.MOVIE })).item!;
      const two = (await chat.addItem({ title: `Keyed mark two ${way}`, kind: ItemKind.MOVIE })).item!;
      const key = `mark-${way}`;
      const first = await script.markItemObtained({ id: one.id, idempotencyKey: key });
      assert.equal(first.item?.status, ItemStatus.OBTAINED);
      const retry = await script.markItemObtained({ id: one.id, idempotencyKey: key });
      assert.equal(retry.item?.id, one.id);
      assert.equal(retry.item?.status, ItemStatus.OBTAINED);
      const other = await refusal(script.markItemObtained({ id: two.id, idempotencyKey: key }));
      assert.equal(other.code, Code.InvalidArgument);
      const [row] = await service.superuser`select status from item where title = ${two.title}`;
      assert.equal(row!.status, 'new', 'the other item was not touched');
      // Without a key the same repeat is refused, so the key is what made the retry safe.
      const keyless = await refusal(script.markItemObtained({ id: one.id }));
      assert.equal(keyless.code, Code.FailedPrecondition);
    });
  });
}
