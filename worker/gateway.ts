import { authorized } from '../src/wire.ts';

export interface Env {
  STORE: DurableObjectNamespace;
  STORAGE_TOKEN: string;
  TEST_LOOPBACK?: string;
}

export const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };

export function failure(status: number) {
  return new Response('{}', { status, headers });
}

export async function storageRequest(request: Request, env: Env, name: 'owner' | 'benchmark', token: string) {
  const url = new URL(request.url);
  const local = env.TEST_LOOPBACK === '1' && url.hostname === '127.0.0.1' && url.protocol === 'http:';
  if (url.protocol !== 'https:' && !local) return failure(403);
  if (!env.STORAGE_TOKEN?.trim() || !token?.trim()) return failure(503);
  if (!authorized(request.headers.get('authorization'), token)) return failure(401);
  if (request.method !== 'POST' || url.pathname !== '/v1/storage' || url.search) return failure(404);
  try {
    // Authentication ends at the gateway. Only the payload belongs in the object.
    return await env.STORE.getByName(name).fetch(request.url, { method: 'POST', body: request.body });
  } catch {
    return failure(503);
  }
}
