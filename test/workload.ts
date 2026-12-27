// Explicit opt-in only: this takes ownership and writes to a disposable store.
import assert from 'node:assert/strict';
import { subscribe } from 'node:diagnostics_channel';
import { startRunner } from '../src/runner.ts';

const { STORAGE_URL, STORAGE_TOKEN } = process.env;
if (!STORAGE_URL || !STORAGE_TOKEN || process.argv[2] !== '--disposable-store') {
  throw new Error('Requires --disposable-store, STORAGE_URL and STORAGE_TOKEN');
}

const calls: number[] = [];
const turns: number[] = [];
const starts = new WeakMap<object, number>();
let attempts = 0;
subscribe('undici:request:create', (message) => {
  const { request } = message as { request: { path: string } };
  if (request.path !== '/v1/storage') return;
  attempts++;
  starts.set(request, performance.now());
});
subscribe('undici:request:trailers', (message) => {
  const { request } = message as { request: object };
  const start = starts.get(request);
  if (start !== undefined) calls.push(performance.now() - start);
});

const apiToken = crypto.randomUUID();
const app = await startRunner(STORAGE_URL, STORAGE_TOKEN, apiToken);
try {
  for (let i = 0; i < 20; i++) {
    const requestId = crypto.randomUUID();
    const start = performance.now();
    const response = await fetch(app.url + '/requests', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ requestId }),
      signal: AbortSignal.timeout(30000),
    });
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { requestId, status: 'done' });
    turns.push(performance.now() - start);
  }
} finally {
  await app.close();
  console.log(`Storage HTTP attempts including startup and shutdown: ${attempts}`);
}
assert.equal(calls.length, attempts);
assert.ok(attempts > 0);
for (const [label, samples] of [['Storage HTTP', calls], ['Synthetic POST', turns]] as const) {
  samples.sort((a, b) => a - b);
  const percentile = (p: number) => samples[Math.ceil(p * samples.length) - 1].toFixed(2);
  console.log(`${label}: n=${samples.length}, p50=${percentile(0.5)} ms, p95=${percentile(0.95)} ms`);
}
