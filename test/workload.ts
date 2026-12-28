// Explicit opt-in only: this takes ownership and writes to a disposable store.
import assert from 'node:assert/strict';
import { subscribe } from 'node:diagnostics_channel';
import { startRunner } from '../src/runner.ts';

const mode = process.argv.length === 3 ? process.argv[2] : undefined;
await using cleanup = new AsyncDisposableStack();
let token, url, worker;
if (mode === '--local') {
  const { startWorker } = await import('./worker.ts');
  token = crypto.randomUUID();
  worker = await startWorker(':memory:', token, { entry: 'worker/benchmark.ts' });
  cleanup.defer(worker.close);
  url = worker.url;
} else if (mode === '--test-worker' || mode === '--disposable-store') {
  const { STORAGE_TOKEN: ownerToken, BENCHMARK_STORAGE_TOKEN: benchmarkSecret } = process.env;
  if (ownerToken !== undefined && benchmarkSecret !== undefined) {
    throw new Error('Refusing mixed credentials: supply only the token for the selected mode');
  }
  url = process.env.STORAGE_URL;
  if (mode === '--test-worker') {
    if (!benchmarkSecret?.trim() || !url) throw new Error('Requires BENCHMARK_STORAGE_TOKEN and STORAGE_URL');
    const { benchmarkToken } = await import('./benchmark-auth.ts');
    token = benchmarkToken(benchmarkSecret);
  } else {
    if (!ownerToken || !url) throw new Error('Requires STORAGE_TOKEN and STORAGE_URL');
    token = ownerToken;
  }
} else {
  throw new Error('Choose --local, --test-worker or --disposable-store');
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
console.log(`Started ${mode} at ${new Date().toISOString()}`);
const runnerStart = performance.now();
const app = await startRunner(url, token, { mode: 'bearer', apiToken });
const startupAttempts = attempts;
console.log(`Runner startup: ${(performance.now() - runnerStart).toFixed(2)} ms, ${startupAttempts} storage attempts`);
let afterStartup, afterSubmissions;
let attemptsBeforeClose: number;
let submissionAttempts: number;
try {
  afterStartup = await worker?.snapshot();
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
  afterSubmissions = await worker?.snapshot();
} finally {
  attemptsBeforeClose = attempts;
  submissionAttempts = attemptsBeforeClose - startupAttempts;
  await app.close();
  console.log(`Finished at ${new Date().toISOString()}: ${turns.length} completed`);
  console.log(`Storage HTTP attempts: ${submissionAttempts} during submissions, ${attempts - attemptsBeforeClose} shutdown, ${attempts} total`);
}
assert.equal(calls.length, attempts);
assert.ok(attempts > 0);
console.log(`Storage HTTP attempts per message: ${submissionAttempts / turns.length}`);
if (worker) {
  assert.ok(afterStartup && afterSubmissions);
  const afterShutdown = await worker.snapshot();
  assert.equal(afterStartup.requests, startupAttempts);
  assert.equal(afterSubmissions.requests, attemptsBeforeClose);
  assert.equal(afterShutdown.requests, attempts);
  const effects = await worker.effectCount();
  assert.equal(effects, turns.length);
  console.log(`Local synthetic effects: ${effects}`);
  const reads = afterSubmissions.reads - afterStartup.reads;
  const writes = afterSubmissions.writes - afterStartup.writes;
  const growth = afterSubmissions.bytes - afterStartup.bytes;
  const shutdownWrites = afterShutdown.writes - afterSubmissions.writes;
  assert.ok(writes > 0 && reads > 0);
  console.log(`Local SQLite startup: ${afterStartup.reads} rows read, ${afterStartup.writes} written, ${afterStartup.bytes} bytes`);
  console.log(`Local SQLite submissions: ${reads} rows read, ${writes} written, ${afterSubmissions.bytes} bytes`);
  console.log(`Local SQLite shutdown: ${afterShutdown.reads - afterSubmissions.reads} rows read, ${shutdownWrites} written, ${afterShutdown.bytes} bytes`);
  console.log(`Per message: ${reads / turns.length} rows read, ${writes / turns.length} written, ${growth / turns.length} bytes growth`);
  const budget = Math.max(0, 100_000 * 0.8 - afterStartup.writes - shutdownWrites);
  const messages = Math.floor(budget * turns.length / writes);
  console.log(`Local write-only estimate: ${messages} synthetic messages/day (100,000 writes, 20% reserve, one start/stop, no extra retries). Not hosted billing.`);
}
for (const [label, samples] of [['Storage HTTP', calls], ['Synthetic POST', turns]] as const) {
  samples.sort((a, b) => a - b);
  const percentile = (p: number) => samples[Math.ceil(p * samples.length) - 1].toFixed(2);
  console.log(`${label}: n=${samples.length}, p50=${percentile(0.5)} ms, p95=${percentile(0.95)} ms`);
}
