import assert from 'node:assert/strict';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import type { ConversationId, Storage } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { connect } from './src/remote.ts';
import { startStorage } from './src/storage.ts';

async function measure(storage: Storage) {
  const commit: number[] = [];
  const read: number[] = [];
  for (let i = -25; i < 250; i++) {
    const id = await storage.mintId<ConversationId>();
    const start = performance.now();
    const result = await storage.commit([[{ type: 'conversation', value: { id } }]], () => {}, context);
    const middle = performance.now();
    const record = await storage.conversation(id, context);
    const end = performance.now();
    assert.equal(result.stored, 1);
    assert.equal(record?.id, id);
    if (i >= 0) {
      commit.push(middle - start);
      read.push(end - middle);
    }
  }
  await storage.close(context);
  return { commit, read };
}

const token = crypto.randomUUID();
const service = await startStorage(':memory:', token);
try {
  const local = await measure(await openNodeSqliteStorage(':memory:'));
  const remote = await measure(await connect(service.url, token));
  console.log('250 sequential samples after 25 warmups per backend, milliseconds');
  for (const op of ['commit', 'read'] as const) {
    const direct = local[op].sort((a, b) => a - b);
    const http = remote[op].sort((a, b) => a - b);
    for (const p of [50, 95]) {
      const index = Math.ceil((p * http.length) / 100) - 1;
      console.log(
        `${op} p${p}: direct ${direct[index].toFixed(3)}, remote ${http[index].toFixed(3)}, delta ${(http[index] - direct[index]).toFixed(3)}`,
      );
    }
  }
} finally {
  await service.close();
}
