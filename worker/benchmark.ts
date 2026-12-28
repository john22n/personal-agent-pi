// Miniflare-only entry point. Wrangler deploys index.ts directly.
import { OwnerStorage as Store } from './index.ts';
export { default } from './index.ts';

type Cursor = ReturnType<SqlStorage['exec']>;

export class OwnerStorage extends Store {
  readonly #cursors: Cursor[];
  #reads = 0;
  #writes = 0;
  #requests = 0;

  constructor(...args: ConstructorParameters<typeof Store>) {
    // Install before the base constructor runs schema initialization.
    const sql = args[0].storage.sql;
    const cursors: Cursor[] = [];
    const exec = sql.exec.bind(sql);
    sql.exec = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) => {
      const cursor = exec<T>(query, ...bindings);
      cursors.push(cursor);
      return cursor;
    };
    super(...args);
    this.#cursors = cursors;
  }

  override async fetch(request: Request) {
    // Only the test harness calls the stub directly. The gateway forwards POSTs only.
    if (request.method === 'GET') {
      return Response.json({
        reads: this.#reads, writes: this.#writes, requests: this.#requests,
        bytes: this.ctx.storage.sql.databaseSize,
      });
    }
    const response = await super.fetch(request);
    // Row counts are final only after the adapter has consumed each cursor.
    for (const cursor of this.#cursors) {
      this.#reads += cursor.rowsRead;
      this.#writes += cursor.rowsWritten;
    }
    this.#cursors.length = 0;
    this.#requests++;
    return response;
  }
}
