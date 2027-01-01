import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import type { SqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite';
import { openProtocol } from './protocol.ts';

export async function openSyntheticStore(db: SqliteDatabase) {
  await db.exec('CREATE TABLE IF NOT EXISTS synthetic_effects (submission_id INTEGER PRIMARY KEY)');
  const protocol = await openProtocol(db, async (tx, batch) => {
    // The sink owns deduplication, even across distinct commits and receipt IDs.
    for (const write of batch) {
      if (write.type === 'submission' && write.value.conversationId === ROOT_CONVERSATION_ID &&
          write.value.type === 'input' && write.value.status === 'done') {
        await tx.run('INSERT INTO synthetic_effects VALUES (?) ON CONFLICT(submission_id) DO NOTHING', write.value.id);
      }
    }
  });
  return {
    ...protocol,
    async effectCount() {
      const row = await db.get<{ count: number }>('SELECT count(*) AS count FROM synthetic_effects');
      return row!.count;
    },
  };
}
