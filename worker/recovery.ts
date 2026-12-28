// Temporary testing entry only. No restart command or caller-selected object.
import testing, { OwnerStorage as Store } from './testing.ts';
import { failure, headers, type Env } from './gateway.ts';
import { authorized } from '../src/wire.ts';
import { compatibleOwnerToken } from '../test/benchmark-auth.ts';

export class OwnerStorage extends Store {
  readonly #instance = crypto.randomUUID();

  override async fetch(request: Request) {
    if (request.method !== 'GET') return super.fetch(request);
    const { effects, submission } = this.ctx.storage.sql.exec(
      'SELECT COUNT(*) AS effects, MIN(submission_id) AS submission FROM synthetic_effects',
    ).one();
    return Response.json({ instance: this.#instance, effects, submission }, { headers });
  }
}

export default {
  async fetch(request: Request, env: Env & { BENCHMARK_STORAGE_TOKEN?: string }) {
    const url = new URL(request.url);
    if (url.pathname !== '/v1/recovery') return testing.fetch(request, env);
    if (url.protocol !== 'https:') return failure(403);
    if (!compatibleOwnerToken(env.STORAGE_TOKEN, env.BENCHMARK_STORAGE_TOKEN)) return failure(503);
    if (!authorized(request.headers.get('authorization'), env.STORAGE_TOKEN)) return failure(401);
    if (request.method !== 'GET' || url.search) return failure(404);
    try {
      return await env.STORE.getByName('owner').fetch(request.url);
    } catch {
      return failure(503);
    }
  },
};
