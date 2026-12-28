import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { startRunner } from '../src/runner.ts';
import { proxy } from './proxy.ts';
import { verifyRecovery } from './recovery.ts';
import { startWorker } from './worker.ts';

async function startTestOwner(t: TestContext, entry = 'worker/testing.ts') {
  const ownerToken = crypto.randomUUID();
  const benchmarkSecret = crypto.randomUUID();
  const worker = await startWorker(':memory:', ownerToken, { entry, benchmarkSecret });
  t.after(worker.close);
  const apiToken = crypto.randomUUID();
  const owner = await startRunner(worker.url, ownerToken, { mode: 'bearer', apiToken });
  t.after(owner.close);
  const headers = { authorization: `Bearer ${apiToken}` };
  const submit = (url: string, requestId: string) => fetch(url + '/requests', {
    method: 'POST', headers, body: JSON.stringify({ requestId }),
  });
  return { ownerToken, benchmarkSecret, worker, owner, apiToken, headers, submit };
}

test('recovery requires a new owner instance before retrying the same submission', async (t) => {
  const { ownerToken, apiToken, benchmarkSecret, worker, owner, submit } = await startTestOwner(t, 'worker/recovery.ts');
  const requestId = crypto.randomUUID();
  const result = await submit(owner.url, requestId);
  const { id } = await result.json();
  const url = 'https://storage.invalid/v1/recovery';
  const probe = (bearer: string) => worker.dispatch(url, { headers: { authorization: `Bearer ${bearer}` } });
  assert.equal((await probe(`benchmark.${benchmarkSecret}`)).status, 401);
  assert.equal((await worker.dispatch(url)).status, 401);
  const events: string[] = [];
  const requests = channel('undici:request:create');
  const record = (message: unknown) => {
    const { request } = message as { request: { origin: string; method: string; path: string } };
    if (request.origin === owner.url) events.push(`${request.method} ${request.path}`);
  };
  requests.subscribe(record);
  t.after(() => { requests.unsubscribe(record); });
  const snapshot = async () => {
    const data = await (await probe(ownerToken)).json();
    events.push('snapshot');
    return data;
  };
  const check = (pause: () => Promise<void>) => verifyRecovery(owner.url, apiToken, requestId, id, snapshot, pause);
  const read = `GET /requests/${requestId}`;
  await assert.rejects(check(async () => {}), /same instance/);
  assert.deepEqual(events, [read, 'snapshot', 'snapshot']);
  events.length = 0;
  await check(async () => {
    await worker.evictOwner();
    events.push('evicted');
  });
  assert.deepEqual(events, [read, 'snapshot', 'evicted', 'snapshot', read, 'POST /requests', read, 'snapshot']);
  assert.equal(await worker.effectCount(), 1);
  assert.equal((await submit(owner.url, 'extra')).status, 200);
  await assert.rejects(check(worker.evictOwner), /exactly one effect/);
});

test('test release preflight rejects the reserved owner prefix', async () => {
  const check = (ownerToken: string) => promisify(execFile)(process.execPath, ['deploy/check-test-credentials.ts'], {
    env: { TEST_STORAGE_TOKEN: ownerToken },
  });
  const ownerToken = crypto.randomUUID();
  await check(ownerToken);
  await assert.rejects(check(`benchmark.${ownerToken}`), /reserved benchmark prefix/);
});

test('mixed benchmark credentials cannot claim either store', async (t) => {
  const { ownerToken, benchmarkSecret, worker, owner, submit } = await startTestOwner(t);
  const network = await proxy(worker.url, () => false);
  t.after(network.close);
  const env = { STORAGE_URL: network.url, STORAGE_TOKEN: ownerToken, BENCHMARK_STORAGE_TOKEN: benchmarkSecret };
  for (const mode of ['--disposable-store', '--test-worker']) {
    await assert.rejects(promisify(execFile)(process.execPath, ['test/workload.ts', mode], { env }), /mixed credentials/i);
  }
  assert.equal(network.requests, 0);
  assert.equal((await submit(owner.url, 'still-owner')).status, 200);
  assert.equal(await worker.effectCount(), 1);
});

test('testing credentials isolate benchmark submissions without replacing the owner', async (t) => {
  const { benchmarkSecret, worker, owner, apiToken, headers, submit } = await startTestOwner(t);
  assert.equal((await submit(owner.url, 'existing')).status, 200);
  const benchmark = await startRunner(worker.url, `benchmark.${benchmarkSecret}`, { mode: 'bearer', apiToken });
  t.after(benchmark.close);
  assert.equal((await fetch(benchmark.url + '/requests/existing', { headers })).status, 404);
  assert.equal((await submit(benchmark.url, 'sample')).status, 200);
  assert.equal((await fetch(owner.url + '/requests/sample', { headers })).status, 404);
  assert.equal((await submit(owner.url, 'after')).status, 200);
  assert.equal(await worker.effectCount('owner'), 2);
  assert.equal(await worker.effectCount('benchmark'), 1);
});

test('benchmark credentials require the testing entry and an independent secret', async () => {
  const ownerToken = crypto.randomUUID();
  const benchmarkSecret = crypto.randomUUID();
  for (const [entry, configuredBenchmarkSecret, bearer, status] of [
    [undefined, benchmarkSecret, `benchmark.${benchmarkSecret}`, 401],
    ['worker/testing.ts', benchmarkSecret, `benchmark.${ownerToken}`, 401],
    ['worker/testing.ts', benchmarkSecret, benchmarkSecret, 401],
    ['worker/testing.ts', undefined, `benchmark.${benchmarkSecret}`, 503],
    ['worker/testing.ts', ownerToken, `benchmark.${ownerToken}`, 503],
    ['worker/testing.ts', ownerToken, ownerToken, 503],
    ['worker/testing.ts', '', 'benchmark.', 503],
  ] as const) {
    const worker = await startWorker(':memory:', ownerToken, { entry, benchmarkSecret: configuredBenchmarkSecret });
    try {
      const response = await fetch(worker.url + '/v1/storage', {
        method: 'POST', headers: { authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ method: 'claim', args: [] }),
      });
      assert.equal(response.status, status);
    } finally {
      await worker.close();
    }
  }
});

test('only the authenticated fixed storage route can claim ownership', async (t) => {
  const token = crypto.randomUUID();
  const worker = await startWorker(':memory:', token);
  t.after(worker.close);
  const request = {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ method: 'claim', args: [] }),
  };
  assert.equal((await worker.dispatch('http://storage.invalid/v1/storage', request)).status, 403);
  assert.equal((await worker.dispatch('https://storage.invalid/v1/storage', request)).status, 200);
  const claim = (authorization?: string, route = '/v1/storage') => fetch(worker.url + route, {
    method: 'POST',
    headers: authorization ? { authorization } : {},
    body: JSON.stringify({ method: 'claim', args: [] }),
  });
  assert.equal((await claim()).status, 401);
  assert.equal((await claim(`Bearer ${crypto.randomUUID()}`)).status, 401);
  assert.equal((await claim(`Bearer ${token}`, '/v1/storage?store=another')).status, 404);
  assert.equal((await claim(`Bearer ${token}`, '/v1/another')).status, 404);
  assert.equal((await claim(`Bearer ${token}`)).status, 200);
});

test('a blank storage secret fails closed and an oversized claim cannot fence a runner', async (t) => {
  const disabled = await startWorker(':memory:', '');
  t.after(disabled.close);
  const token = crypto.randomUUID();
  const worker = await startWorker(':memory:', token);
  t.after(worker.close);
  const send = (url: string, request: object) => fetch(url + '/v1/storage', {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(request),
  });
  const claim = { method: 'claim', args: [] };
  assert.equal((await send(disabled.url, claim)).status, 503);
  const { value: fence } = await (await send(worker.url, claim)).json();
  assert.equal((await send(worker.url, { method: 'renew', args: [fence], fence })).status, 400);
  assert.equal((await send(worker.url, { method: 'renew', args: ['-'.repeat(36)], fence })).status, 400);
  assert.equal((await send(worker.url, { ...claim, extra: 'x'.repeat(1024 * 1024) })).status, 413);
  assert.equal((await send(worker.url, { method: 'mintId', args: [], fence })).status, 200);
});

test('a cold object retains the current fence, outstanding IDs and receipts, not stale authority', async (t) => {
  const token = crypto.randomUUID();
  const dir = await mkdtemp('test-storage-');
  let worker = await startWorker(dir, token);
  t.after(async () => {
    await worker.close();
    await rm(dir, { recursive: true });
  });
  const call = (method: string, fence?: string, args: unknown[] = [], batchId?: string) =>
    fetch(worker.url + '/v1/storage', {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ method, args, fence, batchId }),
    });
  const stale = (await (await call('claim')).json()).value;
  const current = (await (await call('claim')).json()).value;
  const args = [[[{ type: 'conversation', value: { id: 1 } }]]];
  const batch = crypto.randomUUID();
  const receipt = await (await call('commit', current, args, batch)).json();
  assert.equal(receipt.value.stored, 1);
  const reserved = (await (await call('mintId', current)).json()).value;
  await worker.close();
  worker = await startWorker(dir, token);
  assert.equal((await call('commit', stale, args, crypto.randomUUID())).status, 409);
  assert.deepEqual(await (await call('commit', current, args, batch)).json(), receipt);
  assert.ok((await (await call('mintId', current)).json()).value > reserved);
  const pending = [[[{ type: 'conversation', value: { id: reserved } }]]];
  const next = await (await call('commit', current, pending, crypto.randomUUID())).json();
  assert.deepEqual(next.value.seqs, [2]);
});
