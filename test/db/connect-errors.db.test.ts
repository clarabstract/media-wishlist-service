// What a script sees on Connect for each declared error, through a real
// Connect client over the Connect protocol (JSON and binary) and gRPC-Web,
// and on the wire for the Connect protocol's JSON. The earlier hand-written
// contract promised failed_precondition for a mark after obtained and
// not_found for an unknown ID; these tests pin down what the runtime does.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Code, ConnectError } from '@connectrpc/connect';
import { newWireId } from 'service-surfaces-host';
import {
  AlreadyObtainedSchema,
  ItemKind,
  NotFoundSchema,
  ObtainingAfterObtainedSchema,
  SearchingAfterObtainedSchema,
  TitleTakenSchema,
} from '../../src/gen/media_wishlist_pb.js';
import { CONNECT_PREFIX, CONNECT_WAYS, startWishlist, type TestService } from '../support/service.ts';

async function refusal(call: Promise<unknown>): Promise<ConnectError> {
  try {
    await call;
  } catch (error) {
    return ConnectError.from(error);
  }
  assert.fail('the call was not refused');
}

let service: TestService;
let chatToken: string;
let scriptToken: string;
before(async () => {
  service = await startWishlist('wishlist_connect_errors');
  chatToken = await service.chatToken();
  scriptToken = await service.scriptToken();
});
after(() => service.close());

for (const way of CONNECT_WAYS) {
  describe(`over ${way}`, () => {
    it('a mark after obtained is failed_precondition, with the operation\'s error type as a detail', async () => {
      const chat = service.connect(chatToken, way);
      const script = service.connect(scriptToken, way);
      const { item } = await chat.addItem({ title: `Obtained ${way}`, kind: ItemKind.MOVIE });
      await script.markItemObtained({ id: item!.id });
      const cases = [
        [() => script.markItemSearching({ id: item!.id }), SearchingAfterObtainedSchema, 'The item is obtained, so it can’t be marked searching.'],
        [() => script.markItemObtaining({ id: item!.id }), ObtainingAfterObtainedSchema, 'The item is obtained, so it can’t be marked obtaining.'],
        [() => script.markItemObtained({ id: item!.id }), AlreadyObtainedSchema, 'The item is already obtained.'],
      ] as const;
      for (const [call, schema, message] of cases) {
        const error = await refusal(call());
        assert.equal(error.code, Code.FailedPrecondition, schema.typeName);
        assert.equal(error.rawMessage, message);
        assert.equal(error.findDetails(schema)[0]?.message, message);
      }
    });

    it('a mark or removal of an ID that does not exist is not_found, with a NotFound detail', async () => {
      const script = service.connect(scriptToken, way);
      const chat = service.connect(chatToken, way);
      for (const call of [
        () => script.markItemSearching({ id: newWireId() }),
        () => script.markItemObtaining({ id: newWireId() }),
        () => script.markItemObtained({ id: newWireId() }),
        () => chat.removeItem({ id: newWireId() }),
      ]) {
        const error = await refusal(call());
        assert.equal(error.code, Code.NotFound);
        assert.equal(error.findDetails(NotFoundSchema)[0]?.message, 'No item has this ID.');
      }
    });

    it('an ID that is not an ID at all is invalid_argument, not not_found', async () => {
      const error = await refusal(service.connect(scriptToken, way).markItemSearching({ id: 'not-an-id' }));
      assert.equal(error.code, Code.InvalidArgument);
    });

    it('adding a title already on the list is failed_precondition, with TitleTaken carrying the existing item', async () => {
      const chat = service.connect(chatToken, way);
      const { item } = await chat.addItem({ title: `Taken ${way}`, kind: ItemKind.GAME });
      const error = await refusal(chat.addItem({ title: `Taken ${way}`, kind: ItemKind.MOVIE }));
      assert.equal(error.code, Code.FailedPrecondition);
      const [detail] = error.findDetails(TitleTakenSchema);
      assert.equal(detail?.item?.id, item!.id);
      assert.equal(detail?.item?.kind, ItemKind.GAME);
    });
  });
}

describe('on the wire (Connect protocol, JSON)', () => {
  const post = async (method: string, token: string, body: unknown) => {
    const response = await fetch(`${service.url}${CONNECT_PREFIX}${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  it('answers 400 failed_precondition after obtained and 404 not_found for an unknown ID, naming the error type', async () => {
    const added = await post('AddItem', chatToken, { title: 'On the wire', kind: 'ITEM_KIND_SHOW' });
    assert.equal(added.status, 200);
    const id = added.body.item.id;
    assert.equal((await post('MarkItemObtained', scriptToken, { id })).status, 200);
    const after = await post('MarkItemSearching', scriptToken, { id });
    assert.equal(after.status, 400);
    assert.equal(after.body.code, 'failed_precondition');
    assert.equal(after.body.details[0].type, 'media_wishlist.v1.SearchingAfterObtained');
    const missing = await post('MarkItemObtaining', scriptToken, { id: newWireId() });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'not_found');
    assert.equal(missing.body.details[0].type, 'media_wishlist.v1.NotFound');
  });
});
