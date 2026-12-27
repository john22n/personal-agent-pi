import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { startWorker } from './worker.ts';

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
