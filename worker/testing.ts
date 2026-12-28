// Separate test deployment only. Use the real object, not Miniflare's instrumented subclass.
import owner from './index.ts';
import { failure, storageRequest, type Env } from './gateway.ts';
import { benchmarkPrefix, benchmarkToken, compatibleOwnerToken } from '../test/benchmark-auth.ts';
export { OwnerStorage } from './index.ts';

export default {
  fetch(request: Request, env: Env & { BENCHMARK_STORAGE_TOKEN?: string }) {
    const benchmarkSecret = env.BENCHMARK_STORAGE_TOKEN;
    if (!compatibleOwnerToken(env.STORAGE_TOKEN, benchmarkSecret)) return failure(503);
    if (!request.headers.get('authorization')?.startsWith(`Bearer ${benchmarkPrefix}`)) {
      return owner.fetch(request, env);
    }
    if (!benchmarkSecret?.trim()) return failure(503);
    return storageRequest(request, env, 'benchmark', benchmarkToken(benchmarkSecret));
  },
};
