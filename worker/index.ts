import { DurableObject } from 'cloudflare:workers';
import { DurableObjectSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/cloudflare';
import { timingSafeEqual } from 'node:crypto';
import { HttpError } from '../src/http-error.ts';
import { openProtocol, requestLimit } from '../src/protocol.ts';

interface Env {
  STORE: DurableObjectNamespace;
  STORAGE_TOKEN: string;
}

const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };

function failure(status: number) {
  return new Response('{}', { status, headers });
}

export default {
  async fetch(request: Request, env: Env) {
    if (!env.STORAGE_TOKEN?.trim()) return failure(503);
    const expected = Buffer.from(`Bearer ${env.STORAGE_TOKEN}`);
    const auth = Buffer.from(request.headers.get('authorization') ?? '');
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return failure(401);
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/v1/storage' || url.search) return failure(404);
    try {
      return await env.STORE.getByName('owner').fetch(request);
    } catch {
      return failure(503);
    }
  },
};

export class OwnerStorage extends DurableObject<Env> {
  readonly #protocol: ReturnType<typeof openProtocol>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#protocol = ctx.blockConcurrencyWhile(() => openProtocol(new DurableObjectSqliteDatabase(ctx.storage)));
  }

  async fetch(request: Request) {
    if (!request.body) return failure(400);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request.body) {
        size += chunk.byteLength;
        if (size > requestLimit) return failure(413);
        chunks.push(chunk);
      }
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        return failure(400);
      }
      const protocol = await this.#protocol;
      const json = JSON.stringify(await protocol.handle(payload));
      if (Buffer.byteLength(json) > 4 * 1024 * 1024) return failure(413);
      return new Response(json, { headers });
    } catch (error) {
      return failure(error instanceof HttpError ? error.status : 503);
    }
  }
}
