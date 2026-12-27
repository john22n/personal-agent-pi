import { DurableObject } from 'cloudflare:workers';
import { DurableObjectSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/cloudflare';
import { authorized, body, encode, HttpError } from '../src/wire.ts';
import { requestLimit } from '../src/protocol.ts';
import { openSyntheticStore } from '../src/synthetic.ts';

interface Env {
  STORE: DurableObjectNamespace;
  STORAGE_TOKEN: string;
  TEST_LOOPBACK?: string;
}

const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };

function failure(status: number) {
  return new Response('{}', { status, headers });
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    const local = env.TEST_LOOPBACK === '1' && url.hostname === '127.0.0.1' && url.protocol === 'http:';
    if (url.protocol !== 'https:' && !local) return failure(403);
    if (!env.STORAGE_TOKEN?.trim()) return failure(503);
    if (!authorized(request.headers.get('authorization'), env.STORAGE_TOKEN)) return failure(401);
    if (request.method !== 'POST' || url.pathname !== '/v1/storage' || url.search) return failure(404);
    try {
      // Authentication ends at the gateway. Only the payload belongs in the object.
      return await env.STORE.getByName('owner').fetch(request.url, { method: 'POST', body: request.body });
    } catch {
      return failure(503);
    }
  },
};

export class OwnerStorage extends DurableObject<Env> {
  readonly #protocol: ReturnType<typeof openSyntheticStore>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#protocol = ctx.blockConcurrencyWhile(() => openSyntheticStore(new DurableObjectSqliteDatabase(ctx.storage)));
  }

  async fetch(request: Request) {
    if (!request.body) return failure(400);
    try {
      const payload = await body(request.body, requestLimit);
      const protocol = await this.#protocol;
      const json = encode(await protocol.handle(payload));
      return new Response(json, { headers });
    } catch (error) {
      return failure(error instanceof HttpError ? error.status : 503);
    }
  }
}
