import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { connect } from '../src/remote.ts';
import { startStorage } from '../src/storage.ts';
import { startRunner } from '../src/runner.ts';

test('rejects insecure or non-origin storage endpoints before sending credentials', async (t) => {
  const send = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  for (const origin of [
    'http://storage.invalid',
    'http://localhost.invalid',
    'https://user@storage.invalid',
    'https://storage.invalid/other',
    'https://storage.invalid/?store=other',
    'https://storage.invalid/#fragment',
  ]) {
    await assert.rejects(connect(origin, crypto.randomUUID()), /storage origin/i);
  }
  assert.equal(send.mock.callCount(), 0);
});

test('remote storage requires both Access headers on every call and never sends them to loopback', async (t) => {
  const token = crypto.randomUUID();
  const id = crypto.randomUUID();
  const secret = crypto.randomUUID();
  const url = 'https://storage.invalid';
  t.mock.property(process, 'env', { ...process.env, CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' });
  const send = t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const remote = input === url + '/v1/storage';
    assert.equal(headers.get('authorization'), `Bearer ${token}`);
    assert.equal(headers.get('cf-access-client-id'), remote ? id : null);
    assert.equal(headers.get('cf-access-client-secret'), remote ? secret : null);
    assert.equal(init.redirect, 'error');
    return Response.json({ value: JSON.parse(String(init.body)).method === 'claim' ? crypto.randomUUID() : 7 });
  });
  await assert.rejects(connect(url, token), /CF_ACCESS/);
  process.env.CF_ACCESS_CLIENT_ID = id;
  await assert.rejects(connect(url, token), /CF_ACCESS/);
  process.env.CF_ACCESS_CLIENT_SECRET = 'invalid secret';
  await assert.rejects(connect(url, token), /CF_ACCESS/);
  process.env.CF_ACCESS_CLIENT_SECRET = secret;
  await assert.rejects(connect(url, 'invalid\ntoken'), /Invalid storage token/);
  assert.equal(send.mock.callCount(), 0);
  const storage = await connect(url, token);
  assert.equal(await storage.mintId(), 7);
  await connect('http://127.0.0.1', token);
  await connect('https://localhost', token);
  assert.equal(send.mock.callCount(), 4);
});

test('the runner protects compiled assets and requests on one origin', async (t) => {
  const dir = await mkdtemp('test-assets-');
  const cwd = process.cwd();
  t.after(async () => {
    process.chdir(cwd);
    await rm(dir, { recursive: true });
  });
  process.chdir(dir);
  await mkdir('public/assets', { recursive: true });
  await writeFile('public/index.html', '<script src="/assets/app.js"></script>');
  await writeFile('public/assets/app.js', '/* synthetic bundle */');
  await writeFile('public/assets/app.js.map', '{}');
  const storageToken = crypto.randomUUID();
  const apiToken = crypto.randomUUID();
  const db = await startStorage(':memory:', storageToken);
  t.after(db.close);
  const app = await startRunner(db.url, storageToken, apiToken);
  t.after(app.close);
  const headers = { authorization: `Bearer ${apiToken}` };
  for (const path of ['/', '/assets/app.js', '/requests/example']) {
    assert.equal((await fetch(app.url + path)).status, 401);
  }
  const index = await fetch(app.url, { headers });
  assert.match(index.headers.get('content-type')!, /^text\/html/);
  assert.match(await index.text(), /assets\/app.js/);
  const script = await fetch(app.url + '/assets/app.js', { headers });
  assert.equal(await script.text(), '/* synthetic bundle */');
  assert.equal((await fetch(app.url + '/assets/app.js.map', { headers })).status, 404);
  const submission = await fetch(app.url + '/requests', { headers, method: 'POST', body: '{"requestId":"example"}' });
  assert.equal((await submission.json()).status, 'done');
});
