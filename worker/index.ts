import { DurableObject } from 'cloudflare:workers';
import { DurableObjectSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/cloudflare';
import { body, encode, HttpError } from '../src/wire.ts';
import { requestLimit } from '../src/protocol.ts';
import { openSyntheticStore } from '../src/synthetic.ts';
import { failure, headers, storageRequest, type Env } from './gateway.ts';

export default {
  fetch(request: Request, env: Env) {
    return storageRequest(request, env, 'owner', env.STORAGE_TOKEN);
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
