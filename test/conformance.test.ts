import assert from 'node:assert/strict';
import test from 'node:test';
import { createStorageConformance } from '@earendil-works/pi-durable/testing';
import { startStorage } from '../src/storage.ts';
import { connect } from '../src/remote.ts';

const suite = createStorageConformance({
  assertions: {
    ok: assert.ok,
    strictEqual: assert.strictEqual,
    deepEqual: assert.deepEqual,
    partialDeepEqual: assert.partialDeepStrictEqual,
    greaterThan: (actual, expected) => assert.ok(actual > expected),
    rejects: async (operation, message) =>
      assert.rejects(operation, (error) => error instanceof Error && error.message.includes(message)),
  },
  async withStorage(use) {
    const token = crypto.randomUUID();
    const service = await startStorage(':memory:', token);
    try {
      await use(await connect(service.url, token));
    } finally {
      await service.close();
    }
  },
});

for (const example of suite) test(example.name, () => example.run());
