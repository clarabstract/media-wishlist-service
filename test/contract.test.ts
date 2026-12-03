// The committed Connect contract is what the generator writes from the spec
// today, and the contract in AGENTS.md (the baseline scripts are built
// against) is the committed one. No database.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describeService, generateContract } from 'connect-surface/generate';
import { loadTypeDefs } from 'graphql-command-runner';

const read = (file: string) => readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8').replaceAll('\r\n', '\n');
const SPEC = ['spec/framework.graphql', 'spec/schema.graphql'].map((file) => fileURLToPath(new URL(`../${file}`, import.meta.url)));

describe('the Connect contract', () => {
  it('is what the generator writes from the spec, with the committed lock', async () => {
    const { schema, operations } = describeService(await loadTypeDefs(SPEC));
    const lock = read('contract/media_wishlist.proto.lock.json');
    const generated = generateContract({ schema, operations, packageName: 'media_wishlist.v1', serviceName: 'MediaWishlistService', lock });
    assert.equal(generated.proto, read('contract/media_wishlist.proto'), 'run npm run contract and commit the result');
    assert.equal(generated.lock, lock);
  });

  it('is the baseline in AGENTS.md', () => {
    const agents = read('AGENTS.md');
    const block = /```proto\n([\s\S]*?)```/.exec(agents)?.[1];
    assert.equal(block, read('contract/media_wishlist.proto'));
  });
});
