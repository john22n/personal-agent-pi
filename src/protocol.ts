import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { StorageRequestError, type Seq, type Storage, type StorageWrite } from '@earendil-works/pi-durable';
import { SqliteStorage, type SqliteDatabase, type SqliteExecutor } from '@earendil-works/pi-durable/storage/sqlite';
import { createHash } from 'node:crypto';
import { HttpError } from './wire.ts';

export const requestLimit = 1024 * 1024;

function validUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

const reads = new Set<keyof Storage>([
  'conversation',
  'scanConversations',
  'entry',
  'scanEntries',
  'findLatestHeadMarker',
  'task',
  'scanTasks',
  'submission',
  'scanSubmissions',
  'submissionByRequest',
  'document',
  'scanDocuments',
  'findDocument',
]);

export async function openProtocol(
  db: SqliteDatabase,
  onStored: (tx: SqliteExecutor, batch: readonly StorageWrite[]) => Promise<void>,
) {
  await db.exec(`CREATE TABLE IF NOT EXISTS receipts_v1 (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL)`);
  await db.exec(`CREATE TABLE IF NOT EXISTS owner_v1 (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), fence TEXT NOT NULL, minted INTEGER NOT NULL)`);
  // Join Pi's transaction to the receipt transaction. Only the serialized commit below
  // can enter this scope. Pi's internal callback merely buffers provisional seqs.
  let active: SqliteExecutor | undefined;
  const store = await SqliteStorage.open({
    exec: db.exec.bind(db),
    run: db.run.bind(db),
    runCounted: db.runCounted.bind(db),
    get: db.get.bind(db),
    all: db.all.bind(db),
    close: db.close.bind(db),
    transaction: (work) => (active ? work(active) : db.transaction(work)),
  });
  let tail = Promise.resolve();
  return {
    async handle(request: Record<string, unknown>) {
      const { method, args, fence, batchId } = request ?? {};
      if (!Array.isArray(args)) throw new HttpError(400);
      // Keep multi-statement reads on one coherent state, even during concurrent HTTP calls.
      const result = tail.then(async () => {
        if (method === 'claim') {
          const owner = crypto.randomUUID();
          await db.run(`INSERT INTO owner_v1 VALUES (1, ?, 0)
            ON CONFLICT(singleton) DO UPDATE SET fence = excluded.fence`, owner);
          return { value: owner };
        }
        const owner = await db.get<{ fence: string; minted: number }>('SELECT fence, minted FROM owner_v1');
        if (method === 'renew' && owner) {
          // Retry a lost rotation response without ever taking over a different runner.
          const [next] = args;
          if (!validUuid(next) || !validUuid(fence) || next === fence) throw new HttpError(400);
          if (owner.fence === next) return { value: next };
          if (owner.fence !== fence) throw new HttpError(409);
          await db.run('UPDATE owner_v1 SET fence = ?', next);
          return { value: next };
        }
        if (!owner || fence !== owner.fence) throw new HttpError(409);
        if (method === 'mintId' || method === 'reserveIds') {
          // Pi advances its durable ID floor on commit. A live runner can also hold
          // IDs minted but not yet committed when the object is evicted.
          let value, last;
          try {
            value = Math.max(await store.mintId(), owner.minted + 1);
            if (!Number.isSafeInteger(value)) throw new Error('ID space is exhausted');
            last = method === 'reserveIds' ? Math.min(value + 31, Number.MAX_SAFE_INTEGER) : value;
          } catch (error) {
            return { failure: String(error) };
          }
          await db.run('UPDATE owner_v1 SET minted = ?', last);
          return { value: method === 'reserveIds' ? [value, last] : value };
        }
        if (method === 'commit') {
          if (!validUuid(batchId)) throw new HttpError(400);
          const batches: StorageWrite[][] = args[0];
          if (
            !Array.isArray(batches) ||
            !batches.every((batch) => Array.isArray(batch) && batch.length)
          ) {
            throw new HttpError(400);
          }
          if (batches.length > 128 || batches.reduce((n, batch) => n + batch.length, 0) > 1024) {
            throw new HttpError(413);
          }
          const digest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
          return db.transaction(async (tx) => {
            const prior = await tx.get<{ digest: string; result: string }>(
              'SELECT digest, result FROM receipts_v1 WHERE id = ?',
              batchId,
            );
            if (prior) {
              if (prior.digest !== digest) throw new HttpError(409);
              return { value: JSON.parse(prior.result) };
            }
            const seqs: Seq[] = [];
            active = tx;
            try {
              const result = await store.commit(batches, (_, seq) => seqs.push(seq), context);
              for (const batch of batches.slice(0, result.stored)) await onStored(tx, batch);
              const value = {
                batchId,
                seqs,
                stored: result.stored,
                kind: result.kind,
                refused: result.kind === 'refused' ? (result.refused as Error).message : undefined,
              };
              await tx.run(
                'INSERT INTO receipts_v1 VALUES (?, ?, ?)',
                batchId,
                digest,
                JSON.stringify(value),
              );
              return { value };
            } finally {
              active = undefined;
            }
          });
        }
        if (typeof method !== 'string' || !reads.has(method as keyof Storage)) throw new HttpError(400);
        if (
          method.startsWith('scan') &&
          (!Number.isSafeInteger(args[1]) || args[1] < 1 || args[1] > 1024)
        ) {
          return { invalid: 'Scan limit must be an integer from 1 to 1024' };
        }
        try {
          const positional = args.map((value) => value ?? undefined);
          return {
            value: await Reflect.apply(Reflect.get(store, method), store, [...positional, context]),
          };
        } catch (error) {
          if (error instanceof StorageRequestError) return { invalid: error.message };
          throw error;
        }
      });
      tail = result.then(
        () => {},
        () => {},
      );
      return result;
    },
    async close() {
      await tail;
      await store.close(context);
    },
  };
}
