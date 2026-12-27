import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { StorageRequestError, type Seq, type Storage, type StorageWrite } from '@earendil-works/pi-durable';
import { SqliteStorage, type SqliteExecutor } from '@earendil-works/pi-durable/storage/sqlite';
import { openNodeSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createHash } from 'node:crypto';
import { body, HttpError, serve } from './http.ts';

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

export async function startStorage(path: string, token: string, port?: number, host?: string) {
  const db = await openNodeSqliteDatabase(path);
  await db.exec(`CREATE TABLE IF NOT EXISTS receipts_v1 (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL)`);
  await db.exec('CREATE TABLE IF NOT EXISTS synthetic_effects (submission_id INTEGER PRIMARY KEY)');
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
  let owner: string | undefined;
  let tail = Promise.resolve();
  const service = await serve(
    token,
    async (req) => {
      if (req.method !== 'POST' || req.url !== '/v1/storage') throw new HttpError(404);
      const { method, args, fence, batchId } = await body(req, 1024 * 1024);
      if (!Array.isArray(args)) throw new HttpError(400);
      // Keep multi-statement reads on one coherent state, even during concurrent HTTP calls.
      const result = tail.then(async () => {
        if (method === 'claim') {
          owner = crypto.randomUUID();
          return { value: owner };
        }
        if (!owner || fence !== owner) throw new HttpError(409);
        if (method === 'mintId') {
          try {
            return { value: await store.mintId() };
          } catch (error) {
            return { failure: String(error) };
          }
        }
        if (method === 'commit') {
          if (typeof batchId !== 'string' || !/^[a-f0-9-]{36}$/.test(batchId)) throw new HttpError(400);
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
              // Only the durable prefix can produce effects. The same fence and transaction
              // cover Pi completion, the synthetic sink and the replay receipt.
              for (const batch of batches.slice(0, result.stored)) {
                for (const write of batch) {
                  if (write.type === 'submission' && write.value.type === 'input' && write.value.status === 'done') {
                    await tx.run('INSERT INTO synthetic_effects VALUES (?) ON CONFLICT DO NOTHING', write.value.id);
                  }
                }
              }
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
        if (!reads.has(method)) throw new HttpError(400);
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
    port,
    host,
  );
  return {
    url: service.url,
    async effectCount() {
      await tail;
      const row = await db.get<{ count: number }>('SELECT count(*) AS count FROM synthetic_effects');
      return row!.count;
    },
    async close() {
      await service.close();
      await tail;
      await store.close(context);
    },
  };
}

if (import.meta.main) {
  const service = await startStorage(
    process.env.DB_PATH ?? 'storage.sqlite',
    process.env.STORAGE_TOKEN!,
    Number(process.env.PORT ?? 8787),
    process.env.HOST,
  );
  console.log(service.url);
}
